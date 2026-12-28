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
 * Any lasting change made after this returns is reported, so read the file after
 * calling this, not before. Intermediate states may not be: a file created and
 * deleted between polls can pass unnoticed. `fs.watch` alone can't promise even
 * that: on macOS it returns before events flow, and opening any other watcher on
 * the same event loop restarts the stream they share, losing events for all of
 * them. It makes the usual case fast, and polling the file's metadata reports
 * what it misses.
 *
 * Until the directory exists there is only the poll. Watching a parent instead
 * would mean replacing that watcher on every change there, restarting the
 * stream each time. The poll alone doesn't keep the process alive.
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

	let directoryWatcher = watchDirectory(dir, filename, scheduleReport, logger);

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
			directoryWatcher ??= watchDirectory(dir, filename, scheduleReport, logger);
			scheduleReport();
		}
		schedulePoll();
	};

	schedulePoll();

	return {
		dispose: () => {
			disposed = true;
			clearTimeout(debounceTimer);
			clearTimeout(pollTimer);
			directoryWatcher?.close();
		},
	};
}

/** Report events for one file in a directory; undefined when it can't be watched. */
function watchDirectory(
	directory: string,
	filename: string,
	onEvent: () => void,
	logger: LoggerLike | undefined,
): fs.FSWatcher | undefined {
	try {
		const watcher = fs.watch(directory, (_eventType, changedName) => {
			if (changedName === filename) onEvent();
		});
		watcher.on("error", (error) => {
			logger?.warn(`[ai-config] Error watching ${directory}: ${error.message}`);
		});
		return watcher;
	} catch {
		return undefined;
	}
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
