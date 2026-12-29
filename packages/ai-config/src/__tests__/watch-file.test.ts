/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { watchConfigFile } from "../node/watch-file.js";

/** Open directory watchers. They deliver only the events a test emits. */
const watched = vi.hoisted(() => new Map<string, (event: string, name: string) => void>());
vi.mock("fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("fs")>();
	const { EventEmitter } = await import("node:events");
	return {
		...actual,
		watch: (directory: string, listener: (event: string, name: string) => void) => {
			// Throws for a missing directory, as the real one does.
			actual.statSync(directory);
			watched.set(directory, listener);
			return Object.assign(new EventEmitter(), { close: () => watched.delete(directory) });
		},
	};
});

describe("watchConfigFile", () => {
	let root: string;
	let onChange: ReturnType<typeof vi.fn<() => void>>;

	/** Advance fake time in steps small enough for real stat calls to finish between them. */
	async function elapse(ms: number): Promise<void> {
		for (let elapsed = 0; elapsed < ms; elapsed += 100) {
			await vi.advanceTimersByTimeAsync(100);
			await fs.stat(root);
		}
	}

	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		root = await fs.mkdtemp(path.join(os.tmpdir(), "watch-file-"));
		onChange = vi.fn<() => void>();
	});

	afterEach(async () => {
		vi.useRealTimers();
		await fs.rm(root, { recursive: true, force: true });
		watched.clear();
	});

	it("reports an edit once when both an event and a poll see it", async () => {
		const file = path.join(root, "config.json");
		await fs.writeFile(file, "1");
		const watcher = watchConfigFile(file, onChange, undefined);

		await fs.writeFile(file, "two");
		watched.get(root)?.("change", "config.json");
		await elapse(300);
		expect(onChange).toHaveBeenCalledOnce();

		await elapse(5000);
		expect(onChange).toHaveBeenCalledOnce();
		watcher.dispose();
	});

	it("reports each lost edit once, including deletion, and nothing after dispose", async () => {
		const file = path.join(root, "config.json");
		await fs.writeFile(file, "1");
		const watcher = watchConfigFile(file, onChange, undefined);

		await elapse(5000);
		expect(onChange).not.toHaveBeenCalled();

		await fs.writeFile(file, "two");
		await elapse(5000);
		expect(onChange).toHaveBeenCalledTimes(1);

		await fs.rm(file);
		await elapse(5000);
		expect(onChange).toHaveBeenCalledTimes(2);

		watcher.dispose();
		await fs.writeFile(file, "three");
		await elapse(5000);
		expect(onChange).toHaveBeenCalledTimes(2);
		expect(watched.size).toBe(0);
	});

	it("opens no watcher until the file's directory exists", async () => {
		const dir = path.join(root, "a", "b");
		const file = path.join(dir, "config.json");
		const watcher = watchConfigFile(file, onChange, undefined);
		// Watching a busy parent instead would keep restarting the event stream.
		expect([...watched.keys()]).toEqual([]);

		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(file, "1");
		await elapse(5000);

		expect(onChange).toHaveBeenCalledOnce();
		expect([...watched.keys()]).toEqual([dir]);
		watcher.dispose();
	});
});
