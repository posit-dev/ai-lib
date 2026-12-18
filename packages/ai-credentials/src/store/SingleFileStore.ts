/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

/**
 * Single-File Key-Value Secret Store
 *
 * A generic, typed key-value store backed by a single JSON file. Designed for
 * storing small amounts of secret data (OAuth tokens, API keys, credentials).
 *
 * Features:
 * - Atomic writes (temp file + rename) to prevent partial writes
 * - In-process mutex serializes read-modify-write operations (prevents lost updates)
 * - Unique temp files per write to avoid rename collisions between concurrent writers
 * - Secure file permissions (0o600) on Unix
 * - Corruption-tolerant: parse errors result in empty store, next write recovers
 * - Cross-process locking via `withLock(fn)` for multi-process critical sections
 * - File watching via `watch(handler)` with debounced change notifications
 *
 * This package is **generic** — it owns where and how bytes hit disk, but has
 * no knowledge of credential meaning, provider vocabulary, or auth semantics.
 * The store is type-parametric: callers provide their own value types via
 * `get<T>()` / `set<T>()`.
 *
 * Invariant: no imports from `@assistant/*`, `ai-config`, `ai-provider-bridge`,
 * or any SDK package. Dependencies are limited to `fs`/`path` +
 * `proper-lockfile`.
 */

import { watch as fsWatch, promises as fs, type FSWatcher } from "fs";
import * as path from "path";

import lockfile from "proper-lockfile";

import type { LoggerLike, SingleFileStoreConfig, WatchHandle } from "./types.js";

// ---------------------------------------------------------------------------
// Lock options for cross-process locking
// ---------------------------------------------------------------------------

const DEFAULT_LOCK_OPTIONS = {
	retries: { retries: 5, minTimeout: 100, maxTimeout: 1000 },
	stale: 10000, // Consider lock stale after 10 seconds (handles crashes)
};

// ---------------------------------------------------------------------------
// SingleFileStore
// ---------------------------------------------------------------------------

/**
 * Key-value store backed by a single JSON file.
 *
 * The key API uses plain strings. To allow future namespacing (e.g. multi-
 * product stores sharing one file), keys should be structured using a
 * convention like `namespace:key` — the store treats them as opaque strings.
 */
export class SingleFileStore {
	private readonly filePath: string;
	private readonly logger: LoggerLike | undefined;
	private readonly shouldEnforcePermissions = process.platform !== "win32";
	// In-process mutex to serialize read-modify-write operations
	private writePromise: Promise<void> = Promise.resolve();

	constructor(config: SingleFileStoreConfig, logger?: LoggerLike) {
		this.filePath = config.filePath;
		this.logger = logger;
	}

	/** The store's file path, for diagnostics. */
	get location(): string {
		return this.filePath;
	}

	// ========================================================================
	// Read operations
	// ========================================================================

	/**
	 * Get a value by key. Re-asserts the file's secure permissions if they
	 * drifted.
	 */
	async get<T>(key: string): Promise<T | undefined> {
		const data = await this.readStore("repair");
		return data[key] as T | undefined;
	}

	/**
	 * Get a value by key without side effects: unlike {@link get}, it never
	 * changes the file's permissions. For passive inspection (diagnostics).
	 */
	async peek<T>(key: string): Promise<T | undefined> {
		const data = await this.readStore("leave");
		return data[key] as T | undefined;
	}

	/**
	 * Get all keys in the store.
	 */
	async keys(): Promise<string[]> {
		const data = await this.readStore("repair");
		return Object.keys(data);
	}

	// ========================================================================
	// Write operations
	// ========================================================================

	/**
	 * Set a value by key.
	 * Uses an in-process mutex to serialize read-modify-write operations.
	 */
	async set<T>(key: string, value: T): Promise<void> {
		await this.withWriteLock(async () => {
			const data = await this.readStore("repair");
			data[key] = value;
			await this.writeStore(data);
		});
	}

	/**
	 * Delete a key.
	 * Uses an in-process mutex to serialize read-modify-write operations.
	 */
	async delete(key: string): Promise<void> {
		await this.withWriteLock(async () => {
			const data = await this.readStore("repair");
			delete data[key];
			await this.writeStore(data);
		});
	}

	/**
	 * Clear all data.
	 * Uses an in-process mutex to serialize write operations.
	 */
	async clear(): Promise<void> {
		await this.withWriteLock(async () => {
			await this.writeStore({});
		});
	}

	// ========================================================================
	// Cross-process locking
	// ========================================================================

	/**
	 * Execute `fn` while holding a cross-process file lock on the store.
	 *
	 * The store owns the **lock primitive** — the caller decides the **scope**
	 * (which operation is critical). For example, RStudio wraps entire auth
	 * operations in `withLock`, not individual store writes.
	 *
	 * The lock uses `proper-lockfile` with stale-lock handling: a lock held
	 * for more than 10 seconds is considered stale and can be reclaimed.
	 *
	 * @param fn - The function to execute under the lock.
	 * @returns The return value of `fn`.
	 */
	async withLock<T>(fn: () => Promise<T>): Promise<T> {
		await this.ensureFileExists();

		let release: (() => Promise<void>) | undefined;
		try {
			release = await lockfile.lock(this.filePath, DEFAULT_LOCK_OPTIONS);
			this.logger?.debug("[SingleFileStore] Acquired cross-process lock");
			return await fn();
		} finally {
			if (release) {
				await release();
				this.logger?.debug("[SingleFileStore] Released cross-process lock");
			}
		}
	}

	// ========================================================================
	// File watching
	// ========================================================================

	/**
	 * Watch the store file for changes. The returned handle remains compatible
	 * with `Disposable`; its `ready` promise resolves once the watcher is
	 * listening.
	 *
	 * Watches the parent directory, filtered to the store's file name: every
	 * atomic write (temp file + rename) replaces the file, and a watch on the
	 * file alone stays bound to the replaced copy. The file itself is watched
	 * too because on macOS the directory watch starts listening shortly after
	 * it is created, while the file watch is listening at once, so `ready`
	 * holds. Events from both are debounced into one call per burst.
	 *
	 * @param handler - Called when the store file is modified externally.
	 * @returns Watch handle that exposes readiness and stops the watcher on disposal.
	 */
	watch(handler: () => void): WatchHandle {
		let debounceTimer: ReturnType<typeof setTimeout> | undefined;
		let disposed = false;
		const watchers: FSWatcher[] = [];
		let readySettled = false;
		let resolveReady!: () => void;
		let rejectReady!: (error: unknown) => void;

		const ready = new Promise<void>((resolve, reject) => {
			resolveReady = () => {
				if (readySettled) return;
				readySettled = true;
				resolve();
			};
			rejectReady = (error) => {
				if (readySettled) return;
				readySettled = true;
				reject(error);
			};
		});

		const debouncedHandler = () => {
			if (disposed) return;
			if (debounceTimer) clearTimeout(debounceTimer);
			debounceTimer = setTimeout(() => {
				debounceTimer = undefined;
				if (!disposed) handler();
			}, 200);
		};

		void this.ensureFileExists()
			.then(() => {
				if (disposed) {
					resolveReady();
					return;
				}

				const fileName = path.basename(this.filePath);
				const watchPath = (target: string, onEvent: (changed: string | null) => void) => {
					const watcher = fsWatch(target, { persistent: true }, (_event, changed) =>
						onEvent(changed),
					);
					watcher.on("error", (error) => {
						this.logger?.warn(`[SingleFileStore] File watcher error: ${error}`);
					});
					watchers.push(watcher);
				};
				watchPath(path.dirname(this.filePath), (changed) => {
					// Skip siblings such as the write's temp file and the lock
					// directory. Node may omit the name; treat that as a change.
					if (changed === null || changed === fileName) debouncedHandler();
				});
				watchPath(this.filePath, debouncedHandler);
				this.logger?.debug(`[SingleFileStore] Started watching: ${this.filePath}`);
				resolveReady();
			})
			.catch((error: unknown) => {
				for (const watcher of watchers.splice(0)) watcher.close();
				rejectReady(error);
			});

		// Keep initialization failures handled for callers that only use the
		// Disposable API, while preserving rejection for callers awaiting ready.
		void ready.catch((error) => {
			this.logger?.warn(
				`[SingleFileStore] Failed to initialize file watcher for ${this.filePath}: ${error instanceof Error ? error.message : String(error)}`,
			);
		});

		return {
			ready,
			dispose: () => {
				disposed = true;
				if (debounceTimer) clearTimeout(debounceTimer);
				resolveReady();
				for (const watcher of watchers) watcher.close();
			},
		};
	}

	// ========================================================================
	// Private helpers
	// ========================================================================

	/**
	 * Execute a function while holding the in-process write lock.
	 * Serializes all write operations to prevent read-modify-write races.
	 *
	 * WARNING: Not re-entrant. Do not call set/delete/clear from within the
	 * callback, as this will deadlock.
	 */
	private async withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
		// Chain this operation after any pending writes
		const previousPromise = this.writePromise;
		let resolve: () => void;
		this.writePromise = new Promise<void>((r) => {
			resolve = r;
		});

		try {
			// Wait for previous write to complete
			await previousPromise;
			// Execute our read-modify-write
			return await fn();
		} finally {
			// Release the lock for the next writer
			resolve!();
		}
	}

	/**
	 * Read and parse the store file, repairing drifted file permissions unless
	 * `permissions` is `"leave"`. Returns empty object on missing file or parse
	 * error.
	 */
	private async readStore(permissions: "repair" | "leave"): Promise<Record<string, unknown>> {
		let content: string;
		try {
			content = await fs.readFile(this.filePath, "utf-8");
		} catch (error) {
			// File doesn't exist - return empty store
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") {
				return {};
			}
			// Other read error - log and return empty store, with fixed wording
			// and the error code rather than the OS message.
			this.logger?.warn(
				`[SingleFileStore] Failed to read ${this.filePath} (${code ?? "unknown error"}); treating it as an empty store.`,
			);
			return {};
		}
		// Fix permissions on existing files
		if (permissions === "repair") await this.ensurePermissions(this.filePath, 0o600);
		try {
			return JSON.parse(content) as Record<string, unknown>;
		} catch {
			// Fixed wording: the parser's message quotes part of the input, which
			// may be a secret. The next set() overwrites with valid JSON.
			this.logger?.warn(
				`[SingleFileStore] ${this.filePath} is not valid JSON; treating it as an empty store.`,
			);
			return {};
		}
	}

	/**
	 * Write the store atomically with secure permissions.
	 * Uses temp file + rename pattern with unique temp file names
	 * to avoid rename collisions between concurrent writers.
	 */
	private async writeStore(data: Record<string, unknown>): Promise<void> {
		const dir = path.dirname(this.filePath);
		// Use PID in temp file name to avoid collisions between processes
		const tempPath = `${this.filePath}.tmp.${process.pid}`;

		// Ensure directory exists with secure permissions
		await fs.mkdir(dir, { recursive: true, mode: 0o700 });
		await this.ensurePermissions(dir, 0o700);

		try {
			// Write to temp file with secure permissions
			await fs.writeFile(tempPath, JSON.stringify(data, null, 2), {
				encoding: "utf-8",
				mode: 0o600,
			});
			await this.ensurePermissions(tempPath, 0o600);

			// Atomic rename
			await fs.rename(tempPath, this.filePath);
		} finally {
			// Clean up temp file if it still exists (e.g., if rename failed)
			try {
				await fs.unlink(tempPath);
			} catch {
				// Ignore - file was likely already renamed or doesn't exist
			}
		}
	}

	/**
	 * Ensure the store file exists (lockfile and watcher require it).
	 */
	private async ensureFileExists(): Promise<void> {
		const dir = path.dirname(this.filePath);
		try {
			await fs.mkdir(dir, { recursive: true, mode: 0o700 });
			await this.ensurePermissions(dir, 0o700);
		} catch {
			// Directory may already exist
		}

		try {
			await fs.access(this.filePath);
		} catch {
			// File doesn't exist — create it with an empty store
			await fs.writeFile(this.filePath, JSON.stringify({}, null, 2), {
				encoding: "utf-8",
				mode: 0o600,
			});
			await this.ensurePermissions(this.filePath, 0o600);
		}
	}

	/**
	 * Ensure file/directory permissions are correct (Unix only).
	 */
	private async ensurePermissions(filePath: string, mode: number): Promise<void> {
		if (!this.shouldEnforcePermissions) {
			return;
		}

		try {
			const stats = await fs.lstat(filePath);
			if (stats.isSymbolicLink()) {
				return; // Skip symlinks
			}

			const currentMode = stats.mode & 0o777;
			if (currentMode !== mode) {
				await fs.chmod(filePath, mode);
			}
		} catch (error) {
			// Tolerate ENOENT silently (race condition)
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return;
			}
			this.logger?.debug(`[SingleFileStore] Failed to set permissions on ${filePath}: ${error}`);
		}
	}
}
