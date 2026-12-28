/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import * as fs from "fs";
import * as path from "path";

import type { LoggerLike } from "../types.js";
import type { Disposable } from "./types.js";

const DEBOUNCE_MS = 300;
const POLL_INTERVAL_MS = 2000;

/**
 * Watch one config file and call `onChange` after it is edited, created,
 * replaced or deleted. Neither the file nor its directory needs to exist yet.
 * Rapid edits are debounced into one call.
 *
 * Every edit made after this returns is reported, so read the file after
 * calling it, not before. `fs.watch` alone can't promise that: on macOS it
 * returns before events flow, and opening any other watcher on the same event
 * loop restarts the stream they share, losing events for all of them. Directory
 * watchers make the usual case fast, and polling the file's metadata reports
 * what they miss.
 */
export function watchConfigFile(
	filePath: string,
	onChange: () => void,
	logger: LoggerLike | undefined,
): Disposable {
	const filename = path.basename(filePath);
	const dir = path.dirname(filePath);

	let disposed = false;
	let debounceTimer: ReturnType<typeof setTimeout> | undefined;
	let pollTimer: ReturnType<typeof setTimeout> | undefined;
	let fileWatcher: fs.FSWatcher | undefined;
	let ancestorWatcher: fs.FSWatcher | undefined;
	/** The file's metadata as of the last report. */
	let reported = fingerprintSync(filePath);

	const scheduleReport = () => {
		if (disposed) return;
		if (debounceTimer) clearTimeout(debounceTimer);
		debounceTimer = setTimeout(() => {
			debounceTimer = undefined;
			// Before the callback reads the file, so an edit during that read
			// still differs from `reported` at the next poll.
			reported = fingerprintSync(filePath);
			onChange();
		}, DEBOUNCE_MS);
	};

	const schedulePoll = () => {
		pollTimer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
		pollTimer.unref();
	};

	const poll = async () => {
		const baseline = reported;
		const current = await fingerprint(filePath);
		if (disposed) return;
		// A pending or just-made report already covers what this poll saw.
		if (!debounceTimer && reported === baseline && current !== baseline) {
			// The directory's creation can be missed too.
			if (!fileWatcher) attach();
			scheduleReport();
		}
		schedulePoll();
	};

	/** Watch the file's directory or, until it exists, its nearest existing ancestor. */
	const attach = () => {
		ancestorWatcher?.close();
		ancestorWatcher = undefined;

		if (fs.existsSync(dir)) {
			fileWatcher = watchDirectory(dir, logger, (changedName) => {
				if (changedName === filename) scheduleReport();
			});
			return;
		}

		ancestorWatcher = watchDirectory(nearestExistingAncestor(dir), logger, (changedName) => {
			if (disposed || !changedName) return;
			attach();
			// The new directory may already contain the file.
			if (fileWatcher) scheduleReport();
		});
	};

	attach();
	schedulePoll();

	return {
		dispose: () => {
			disposed = true;
			clearTimeout(debounceTimer);
			clearTimeout(pollTimer);
			fileWatcher?.close();
			ancestorWatcher?.close();
		},
	};
}

/** `fs.watch` a directory; undefined when it can't be watched. */
function watchDirectory(
	directory: string,
	logger: LoggerLike | undefined,
	onEvent: (changedName: string | null) => void,
): fs.FSWatcher | undefined {
	try {
		const watcher = fs.watch(directory, (_eventType, changedName) => onEvent(changedName));
		watcher.on("error", (error) => {
			logger?.warn(`[ai-config] Error watching ${directory}: ${error.message}`);
		});
		return watcher;
	} catch {
		logger?.debug(`[ai-config] Cannot watch ${directory}`);
		return undefined;
	}
}

function nearestExistingAncestor(directory: string): string {
	let current = directory;
	while (!fs.existsSync(current)) {
		const parent = path.dirname(current);
		if (parent === current) return current;
		current = parent;
	}
	return current;
}

function fingerprintSync(filePath: string): string {
	try {
		return describeStats(fs.statSync(filePath, { bigint: true }));
	} catch (error) {
		return describeStatError(error);
	}
}

async function fingerprint(filePath: string): Promise<string> {
	try {
		return describeStats(await fs.promises.stat(filePath, { bigint: true }));
	} catch (error) {
		return describeStatError(error);
	}
}

function describeStats(stats: fs.BigIntStats): string {
	return [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(":");
}

function describeStatError(error: unknown): string {
	return error instanceof Error && "code" in error ? String(error.code) : "unreadable";
}
