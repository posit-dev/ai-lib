/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createConfigFileFixture } from "../../tests/helpers/config-file-fixture.js";
import type { ConfigFileFixture } from "../../tests/helpers/config-file-fixture.js";
import type { ProviderCatalogChange } from "../node/types.js";
import { watchResolvedProviderCatalog } from "../node/watch-catalog.js";

/** Results for the next config reads, in order; the real file is read once empty. */
const reads = vi.hoisted((): { queued: Promise<string>[] } => ({ queued: [] }));

// Every directory watcher loses all of its events, as macOS can do while it
// starts or restarts a process's event stream.
vi.mock("fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("fs")>();
	const { EventEmitter } = await import("node:events");
	const readFile = (file: string, encoding: BufferEncoding) =>
		reads.queued.shift() ?? actual.promises.readFile(file, encoding);
	return {
		...actual,
		promises: { ...actual.promises, readFile },
		watch: () => Object.assign(new EventEmitter(), { close() {} }),
	};
});

describe("watchResolvedProviderCatalog when file events are lost", () => {
	let fixture: ConfigFileFixture;

	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		fixture = await createConfigFileFixture();
	});

	afterEach(async () => {
		vi.useRealTimers();
		await fixture.cleanup();
	});

	it("still emits an edit", async () => {
		await fixture.writeRawJsonc('{ "providers": {');
		const changes: ProviderCatalogChange[] = [];
		const watcher = watchResolvedProviderCatalog((change) => changes.push(change), {
			configPath: fixture.configPath,
			envVars: {},
		});
		try {
			await watcher.ready;
			await fixture.writeRawJsonc('{\n  "providers": [\n}');

			await vi.waitFor(() => expect(changes).toHaveLength(1), { interval: 100, timeout: 4000 });
			expect(changes[0]?.issues[0]?.message).toContain("ValueExpected");
		} finally {
			watcher.dispose();
		}
	});

	it("doesn't let a slow initial read replace a newer rebuild", async () => {
		const config = (enabled: boolean) => JSON.stringify({ providers: { anthropic: { enabled } } });
		let finishInitialRead = (_content: string) => {};
		reads.queued = [
			new Promise((resolve) => (finishInitialRead = resolve)),
			Promise.resolve(config(false)),
		];
		let signal = () => {};
		const changes: ProviderCatalogChange[] = [];
		const watcher = watchResolvedProviderCatalog((change) => changes.push(change), {
			configPath: fixture.configPath,
			envVars: {},
			legacyPositronSettings: {
				get: () => undefined,
				watch: (onChange) => {
					signal = onChange;
					return { dispose() {} };
				},
			},
		});
		try {
			// Only the debounce elapses, not a poll. The second read is ready at
			// once, so an overlapping rebuild would finish here, before the first.
			signal();
			await vi.advanceTimersByTimeAsync(300);
			finishInitialRead(config(true));
			await vi.advanceTimersByTimeAsync(0);

			expect(
				changes.map(({ catalog }) => catalog.find(({ id }) => id === "anthropic")?.enabled),
			).toEqual([false]);
		} finally {
			watcher.dispose();
		}
	});

	it("reports nothing from a read that finishes after disposal", async () => {
		const config = (enabled: boolean) => JSON.stringify({ providers: { anthropic: { enabled } } });
		const heldRead = () => {
			let finish = (_content: string) => {};
			reads.queued.push(new Promise((resolve) => (finish = resolve)));
			return (content: string) => finish(content);
		};
		let signal = () => {};
		const changes: ProviderCatalogChange[] = [];
		const start = () =>
			watchResolvedProviderCatalog((change) => changes.push(change), {
				configPath: fixture.configPath,
				envVars: {},
				legacyPositronSettings: {
					get: () => undefined,
					watch: (onChange) => {
						signal = onChange;
						return { dispose() {} };
					},
				},
			});

		const finishInitialRead = heldRead();
		const disposedFirst = start();
		await vi.advanceTimersByTimeAsync(0);
		expect(reads.queued).toHaveLength(0);
		disposedFirst.dispose();
		finishInitialRead(config(true));
		expect(await disposedFirst.ready).toBeUndefined();

		reads.queued = [Promise.resolve(config(true))];
		const disposedLater = start();
		expect(await disposedLater.ready).toBeDefined();
		const finishRebuildRead = heldRead();
		signal();
		await vi.advanceTimersByTimeAsync(300);
		expect(reads.queued).toHaveLength(0);
		disposedLater.dispose();
		finishRebuildRead(config(false));
		await vi.advanceTimersByTimeAsync(0);
		expect(changes).toHaveLength(0);
	});
});
