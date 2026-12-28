/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createConfigFileFixture } from "../../tests/helpers/config-file-fixture.js";
import type { ConfigFileFixture } from "../../tests/helpers/config-file-fixture.js";
import type { ProviderCatalogChange } from "../node/types.js";
import { watchResolvedProviderCatalog } from "../node/watch-catalog.js";

/** Holds back the result of each config read that starts while it is set. */
const reads = vi.hoisted((): { held: Promise<void> | undefined; loaded: number } => ({
	held: undefined,
	loaded: 0,
}));

// Every directory watcher loses all of its events, as macOS can do while it
// starts or restarts a process's event stream.
vi.mock("fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("fs")>();
	const { EventEmitter } = await import("node:events");
	const readFile = async (file: string, encoding: BufferEncoding) => {
		const { held } = reads;
		const content = await actual.promises.readFile(file, encoding);
		reads.loaded += 1;
		await held;
		return content;
	};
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

	it("emits an edit made while a slow initial read is still in flight", async () => {
		await fixture.writeTypedConfig({ providers: { anthropic: { enabled: true } } });
		let release = () => {};
		reads.held = new Promise((resolve) => (release = resolve));
		reads.loaded = 0;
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
			await vi.waitFor(() => expect(reads.loaded).toBe(1));
			reads.held = undefined;
			await fixture.writeTypedConfig({ providers: { anthropic: { enabled: false } } });
			signal();
			await vi.advanceTimersByTimeAsync(300);
			// Time for an overlapping rebuild, if one started, to finish first.
			for (let i = 0; i < 20; i++) await fixture.readRaw();
			release();

			await vi.waitFor(() => expect(changes).toHaveLength(1), { interval: 100, timeout: 4000 });
			expect(changes[0]?.catalog.find(({ id }) => id === "anthropic")?.enabled).toBe(false);
		} finally {
			watcher.dispose();
		}
	});
});
