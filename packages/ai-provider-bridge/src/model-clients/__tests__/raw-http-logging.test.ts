/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2026 Posit Software, PBC. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	configureRawHttpLogging,
	resetRawHttpLoggingForTests,
	withRawHttpLogging,
} from "../raw-http-logging";

let workDir: string;

beforeEach(() => {
	workDir = mkdtempSync(join(tmpdir(), "raw-http-logging-test-"));
});

afterEach(() => {
	resetRawHttpLoggingForTests();
	rmSync(workDir, { recursive: true, force: true });
});

/** Keep the fallback directory absent so only the override can enable logging. */
function useOverrideDir(dir: string): void {
	configureRawHttpLogging({ outputDir: join(workDir, "late-binding-unused"), overrideDir: dir });
}

function listFiles(dir: string): string[] {
	return readdirSync(dir).sort();
}

function readPair(dir: string): { request: Buffer; response: Buffer } {
	const files = listFiles(dir);
	const requestFile = files.find((f) => f.endsWith("-request.http"));
	const responseFile = files.find((f) => f.endsWith("-response.http"));
	if (!requestFile || !responseFile) {
		throw new Error(`Expected request/response pair, found: ${files.join(", ")}`);
	}
	// Pair must share a base name.
	expect(requestFile.replace("-request.http", "")).toBe(responseFile.replace("-response.http", ""));
	return {
		request: readFileSync(join(dir, requestFile)),
		response: readFileSync(join(dir, responseFile)),
	};
}

/** Split a raw .http log file into header section text and body bytes. */
function splitMessage(contents: Buffer): { head: string; body: Buffer } {
	const separator = contents.indexOf("\n\n");
	expect(separator).toBeGreaterThan(-1);
	return {
		head: contents.subarray(0, separator).toString("utf8"),
		body: contents.subarray(separator + 2),
	};
}

function sseStream(chunks: string[]): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	return new ReadableStream({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(encoder.encode(chunk));
			}
			controller.close();
		},
	});
}

function fakeSseFetch(chunks: string[]): typeof globalThis.fetch {
	return async () =>
		new Response(sseStream(chunks), {
			status: 200,
			headers: {
				"content-type": "text/event-stream",
				"anthropic-ratelimit-tokens-remaining": "19999",
				"set-cookie": "session=abc123; HttpOnly",
			},
		});
}

/**
 * Wait until `count` log files exist. Log files are published via
 * temp-file-plus-rename, so an existing `.http` file holds complete contents.
 */
async function waitForFiles(count: number): Promise<void> {
	const deadline = Date.now() + 5000;
	for (;;) {
		const files = listFiles(workDir).filter((f) => f.endsWith(".http"));
		if (files.length >= count) {
			return;
		}
		if (Date.now() > deadline) {
			throw new Error(`Timed out waiting for ${count} log files, found: ${files.join(", ")}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** Wait until the request/response pair has been fully written. */
async function waitForPair(): Promise<void> {
	await waitForFiles(2);
}

describe("withRawHttpLogging", () => {
	it("returns undefined when disabled (no override, no configured dir)", () => {
		expect(withRawHttpLogging(undefined, { provider: "test", model: "m" })).toBeUndefined();
	});

	it("returns undefined when the configured dir does not exist", () => {
		configureRawHttpLogging({ outputDir: join(workDir, "does-not-exist"), overrideDir: undefined });
		expect(withRawHttpLogging(undefined, { provider: "test", model: "m" })).toBeUndefined();
	});

	it("enables when the configured dir exists (late binding)", () => {
		const logDir = join(workDir, "raw-http");
		configureRawHttpLogging({ outputDir: logDir, overrideDir: undefined });
		expect(withRawHttpLogging(undefined, { provider: "test", model: "m" })).toBeUndefined();
		mkdirSync(logDir);
		expect(withRawHttpLogging(undefined, { provider: "test", model: "m" })).toBeDefined();
	});

	it("the override enables logging over a missing configured dir and creates it", () => {
		const logDir = join(workDir, "env-logs");
		useOverrideDir(logDir);
		expect(withRawHttpLogging(undefined, { provider: "test", model: "m" })).toBeDefined();
		expect(existsSync(logDir)).toBe(true);
	});

	it("ignores PA_RAW_HTTP_LOG_DIR in process.env", () => {
		configureRawHttpLogging({ outputDir: join(workDir, "nope"), overrideDir: undefined });
		vi.stubEnv("PA_RAW_HTTP_LOG_DIR", join(workDir, "env-logs"));
		try {
			expect(withRawHttpLogging(undefined, { provider: "test", model: "m" })).toBeUndefined();
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("recreates a deleted override dir between calls", () => {
		const first = join(workDir, "env-logs");
		useOverrideDir(first);
		expect(withRawHttpLogging(undefined, { provider: "test", model: "m" })).toBeDefined();
		expect(existsSync(first)).toBe(true);

		rmSync(first, { recursive: true, force: true });
		expect(withRawHttpLogging(undefined, { provider: "test", model: "m" })).toBeDefined();
		expect(existsSync(first)).toBe(true);
	});

	it("creates the override directory and log files owner-only", async () => {
		if (process.platform === "win32") return; // POSIX permission bits don't apply
		const logDir = join(workDir, "env-logs-perms");
		useOverrideDir(logDir);
		const wrapped = withRawHttpLogging(fakeSseFetch(["data: [DONE]\n\n"]), {
			provider: "test",
			model: "m",
		});
		const response = await wrapped!("https://api.example.com/v1/chat", {
			method: "POST",
			body: "{}",
		});
		await response.arrayBuffer();

		// Log files publish asynchronously via temp-file-plus-rename.
		const deadline = Date.now() + 5000;
		for (;;) {
			const files = existsSync(logDir) ? listFiles(logDir).filter((f) => f.endsWith(".http")) : [];
			if (files.length >= 2) break;
			if (Date.now() > deadline) {
				throw new Error("Timed out waiting for log files");
			}
			await new Promise((resolve) => setTimeout(resolve, 10));
		}

		// Bodies are unredacted (prompts, tool output), so both the
		// auto-created directory and the log files are owner-only.
		expect(statSync(logDir).mode & 0o777).toBe(0o700);
		for (const f of listFiles(logDir).filter((f) => f.endsWith(".http"))) {
			expect(statSync(join(logDir, f)).mode & 0o777).toBe(0o600);
		}
	});

	it("tightens a pre-existing permissive override directory to owner-only", () => {
		if (process.platform === "win32") return; // POSIX permission bits don't apply
		const logDir = join(workDir, "env-logs");
		mkdirSync(logDir, { mode: 0o755 });
		useOverrideDir(logDir);

		expect(withRawHttpLogging(undefined, { provider: "test", model: "m" })).toBeDefined();
		// mkdir's mode only applies to directories it creates; an existing
		// permissive directory is hardened before any log is written.
		expect(statSync(logDir).mode & 0o777).toBe(0o700);
	});

	it("refuses a symlinked override directory", () => {
		if (process.platform === "win32") return; // symlink rules differ on Windows
		const target = join(workDir, "real");
		mkdirSync(target);
		const link = join(workDir, "link");
		symlinkSync(target, link);
		useOverrideDir(link);

		// The path resolves to a real directory but its final entry is a
		// symlink: logging stays disabled rather than following it.
		expect(withRawHttpLogging(undefined, { provider: "test", model: "m" })).toBeUndefined();
	});

	it("hardens the late-binding directory and refuses a non-directory", () => {
		if (process.platform === "win32") return; // POSIX permission bits don't apply
		const logDir = join(workDir, "raw-http");
		mkdirSync(logDir, { mode: 0o755 });
		configureRawHttpLogging({ outputDir: logDir, overrideDir: undefined });

		expect(withRawHttpLogging(undefined, { provider: "test", model: "m" })).toBeDefined();
		expect(statSync(logDir).mode & 0o777).toBe(0o700);

		// A regular file at the configured path is not a log directory.
		const file = join(workDir, "not-a-dir");
		writeFileSync(file, "x");
		configureRawHttpLogging({ outputDir: file, overrideDir: undefined });
		expect(withRawHttpLogging(undefined, { provider: "test", model: "m" })).toBeUndefined();
	});

	it("writes request and response files with byte-identical bodies", async () => {
		useOverrideDir(workDir);
		const requestBody = JSON.stringify({ prompt: "héllo wörld ✨", n: 1 });
		const sseChunks = [
			'data: {"delta":"héllo"}\n\n',
			'data: {"delta":" wörld ✨"}\n\n',
			"data: [DONE]\n\n",
		];
		const wrapped = withRawHttpLogging(fakeSseFetch(sseChunks), {
			provider: "test-provider",
			model: "test/model:1",
		});
		expect(wrapped).toBeDefined();

		const response = await wrapped!("https://api.example.com/v1/chat?x=1", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer sk-secret-key",
				"x-api-key": "another-secret",
			},
			body: requestBody,
		});
		// Consume the SDK-visible stream.
		const seenByConsumer = Buffer.from(await response.arrayBuffer());
		await waitForPair();

		const { request, response: responseFile } = readPair(workDir);

		// Request: well-formed head, byte-identical body.
		const loggedRequest = splitMessage(request);
		expect(loggedRequest.head).toContain("POST /v1/chat?x=1 HTTP/1.1");
		expect(loggedRequest.head).toContain("host: api.example.com");
		expect(loggedRequest.head).toContain("content-type: application/json");
		expect(loggedRequest.body.equals(Buffer.from(requestBody, "utf8"))).toBe(true);

		// Response: byte-identical reassembled SSE body.
		const res = splitMessage(responseFile);
		expect(res.head).toContain("HTTP/1.1 200");
		expect(res.body.equals(Buffer.from(sseChunks.join(""), "utf8"))).toBe(true);

		// The consumer saw the same bytes that were logged.
		expect(seenByConsumer.equals(Buffer.from(sseChunks.join(""), "utf8"))).toBe(true);
	});

	it("redacts credential-bearing headers but not other headers or the body", async () => {
		useOverrideDir(workDir);
		const wrapped = withRawHttpLogging(fakeSseFetch(["data: [DONE]\n\n"]), {
			provider: "test",
			model: "m",
		});
		const response = await wrapped!("https://api.example.com/v1/chat", {
			method: "POST",
			headers: {
				authorization: "Bearer sk-secret",
				"x-api-key": "secret2",
				"x-custom-auth-token": "secret3",
				cookie: "session=secret4",
				"content-type": "application/json",
			},
			body: "sk-secret stays in the body verbatim",
		});
		await response.arrayBuffer();
		await waitForPair();

		const { head } = splitMessage(readPair(workDir).request);
		expect(head).toContain("authorization: [REDACTED]");
		expect(head).toContain("x-api-key: [REDACTED]");
		expect(head).toContain("x-custom-auth-token: [REDACTED]");
		// Cookies carry reusable session credentials and must be redacted.
		expect(head).toContain("cookie: [REDACTED]");
		expect(head).toContain("content-type: application/json");
		expect(head).not.toContain("sk-secret");
		expect(head).not.toContain("secret4");

		// Rate-limit style headers mentioning "tokens" are not credentials.
		const resHead = splitMessage(readPair(workDir).response).head;
		expect(resHead).toContain("content-type: text/event-stream");
		expect(resHead).toContain("anthropic-ratelimit-tokens-remaining: 19999");
		expect(resHead).toContain("set-cookie: [REDACTED]");
		expect(resHead).not.toContain("session=abc123");

		// Bodies are never redacted.
		const { body } = splitMessage(readPair(workDir).request);
		expect(body.toString("utf8")).toBe("sk-secret stays in the body verbatim");
	});

	it("sanitizes provider/model for file names", async () => {
		useOverrideDir(workDir);
		const wrapped = withRawHttpLogging(fakeSseFetch(["data: [DONE]\n\n"]), {
			provider: "my provider",
			model: "a/b:c",
		});
		const response = await wrapped!("https://api.example.com/", { method: "POST", body: "{}" });
		await response.arrayBuffer();
		await waitForPair();

		const files = listFiles(workDir);
		expect(files.some((f) => f.includes("my-provider") && f.includes("a-b-c"))).toBe(true);
	});

	it("names files with the request session so interleaved requests can be grouped", async () => {
		useOverrideDir(workDir);
		const session = "10000000-0000-4000-8000-000000000001:20000000-0000-4000-8000-000000000002";
		const wrapped = withRawHttpLogging(fakeSseFetch(["data: [DONE]\n\n"]), {
			provider: "anthropic",
			model: "claude-opus-5-5",
			session,
		});
		const response = await wrapped!("https://api.example.com/", { method: "POST", body: "{}" });
		await response.arrayBuffer();
		await waitForPair();

		const files = listFiles(workDir);
		expect(files).toHaveLength(2);
		for (const f of files) {
			expect(f).toContain(
				"-anthropic-claude-opus-5-5-session.10000000-0000-4000-8000-000000000001-20000000-0000-4000-8000-000000000002-",
			);
		}
		// The session is a file-name label only; the logged body is the wire body.
		expect(splitMessage(readPair(workDir).request).body.toString("utf8")).toBe("{}");
	});

	it("bounds long model IDs in file names with a stable hash suffix", async () => {
		useOverrideDir(workDir);
		const longModel = `arn:aws:bedrock:us-east-1:123456789012:inference-profile/${"x".repeat(300)}`;
		const wrapped = withRawHttpLogging(fakeSseFetch(["data: [DONE]\n\n"]), {
			provider: "test",
			model: longModel,
		});
		const response = await wrapped!("https://api.example.com/", { method: "POST", body: "{}" });
		await response.arrayBuffer();
		await waitForPair();

		// Both files publish despite the overlong model ID, with a bounded,
		// still-readable name.
		const files = listFiles(workDir);
		expect(files.some((f) => f.endsWith("-request.http"))).toBe(true);
		expect(files.some((f) => f.endsWith("-response.http"))).toBe(true);
		for (const f of files) {
			expect(f.length).toBeLessThan(200);
			expect(f).toContain("arn-aws-bedrock");
		}
	});

	it("logs GET by default, honoring Request and init method overrides", async () => {
		useOverrideDir(workDir);
		const wrapped = withRawHttpLogging(fakeSseFetch(["data: [DONE]\n\n"]), {
			provider: "test",
			model: "m",
		});

		// URL-string call with no init: Fetch sends GET.
		await (await wrapped!("https://api.example.com/a")).text();
		// Request object: its method wins.
		await (await wrapped!(new Request("https://api.example.com/b", { method: "PUT" }))).text();
		// init.method overrides the default.
		await (await wrapped!("https://api.example.com/c", { method: "POST", body: "{}" })).text();

		await waitForFiles(6);
		const heads = listFiles(workDir)
			.filter((f) => f.endsWith("-request.http"))
			.map((f) => splitMessage(readFileSync(join(workDir, f))).head);
		expect(heads.some((h) => h.includes("GET /a HTTP/1.1"))).toBe(true);
		expect(heads.some((h) => h.includes("PUT /b HTTP/1.1"))).toBe(true);
		expect(heads.some((h) => h.includes("POST /c HTTP/1.1"))).toBe(true);
	});

	it("writes a response file with an error marker when fetch throws", async () => {
		useOverrideDir(workDir);
		const failing: typeof globalThis.fetch = async () => {
			throw new Error("connection refused");
		};
		const wrapped = withRawHttpLogging(failing, { provider: "test", model: "m" });
		await expect(
			wrapped!("https://api.example.com/", { method: "POST", body: "{}" }),
		).rejects.toThrow("connection refused");
		await waitForPair();

		const files = listFiles(workDir);
		const responseFile = files.find((f) => f.endsWith("-response.http"));
		expect(responseFile).toBeDefined();
		expect(readFileSync(join(workDir, responseFile!), "utf8")).toContain(
			"[error: connection refused]",
		);
	});

	it("forwards consumer cancellation to the source and logs partial bytes with a marker", async () => {
		useOverrideDir(workDir);
		const encoder = new TextEncoder();
		let sourceCancelled = false;
		const source = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode('data: {"delta":"a"}\n\n'));
				// Never closes: the consumer cancels mid-stream.
			},
			cancel() {
				sourceCancelled = true;
			},
		});
		const wrapped = withRawHttpLogging(async () => new Response(source, { status: 200 }), {
			provider: "test",
			model: "m",
		});

		const response = await wrapped!("https://api.example.com/v1/chat", {
			method: "POST",
			body: "{}",
		});
		const reader = response.body!.getReader();
		const first = await reader.read();
		expect(first.done).toBe(false);
		await reader.cancel();

		// Cancellation propagated through the logging wrapper to the source.
		expect(sourceCancelled).toBe(true);

		await waitForPair();
		const res = splitMessage(readPair(workDir).response);
		expect(res.body.toString("utf8")).toContain('"delta":"a"');
		expect(res.body.toString("utf8")).toContain("[error: stream cancelled by consumer]");
	});

	it("preserves a source cancellation rejection while logging partial bytes", async () => {
		useOverrideDir(workDir);
		const encoder = new TextEncoder();
		const source = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode('data: {"delta":"a"}\n\n'));
			},
			cancel() {
				throw new Error("source cancel failed");
			},
		});
		const wrapped = withRawHttpLogging(async () => new Response(source, { status: 200 }), {
			provider: "test",
			model: "m",
		});

		const response = await wrapped!("https://api.example.com/v1/chat", {
			method: "POST",
			body: "{}",
		});
		const reader = response.body!.getReader();
		await reader.read();
		await expect(reader.cancel()).rejects.toThrow("source cancel failed");

		await waitForPair();
		const res = splitMessage(readPair(workDir).response);
		expect(res.body.toString("utf8")).toContain('"delta":"a"');
		expect(res.body.toString("utf8")).toContain("[error: stream cancelled by consumer]");
	});

	it("does not buffer ahead of a slow consumer", async () => {
		useOverrideDir(workDir);
		const encoder = new TextEncoder();
		let produced = 0;
		const source = new ReadableStream<Uint8Array>({
			pull(controller) {
				produced++;
				if (produced <= 100) {
					controller.enqueue(encoder.encode(`chunk${produced}\n`));
				} else {
					controller.close();
				}
			},
		});
		const wrapped = withRawHttpLogging(async () => new Response(source, { status: 200 }), {
			provider: "test",
			model: "m",
		});

		const response = await wrapped!("https://api.example.com/v1/chat", {
			method: "POST",
			body: "{}",
		});
		const reader = response.body!.getReader();
		await reader.read();
		// Give an eager background drainer (the bug this guards against) time
		// to run ahead if one exists.
		await new Promise((resolve) => setTimeout(resolve, 50));

		// The pass-through may only run ahead by its internal queue (a handful
		// of chunks), never the whole stream.
		expect(produced).toBeLessThanOrEqual(5);
		await reader.cancel();
	});

	it("logs partial bytes plus an error marker when the stream fails mid-body", async () => {
		useOverrideDir(workDir);
		const encoder = new TextEncoder();
		// Error from pull (a pending read) — erroring in start with no pending
		// read surfaces as an unhandled rejection in Node.
		let pulls = 0;
		const source = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulls++;
				if (pulls === 1) {
					controller.enqueue(encoder.encode('data: {"delta":"a"}\n\n'));
				} else {
					controller.error(new Error("boom"));
				}
			},
		});
		const wrapped = withRawHttpLogging(async () => new Response(source, { status: 200 }), {
			provider: "test",
			model: "m",
		});

		const response = await wrapped!("https://api.example.com/v1/chat", {
			method: "POST",
			body: "{}",
		});
		const reader = response.body!.getReader();
		await reader.read();
		await expect(reader.read()).rejects.toThrow("boom");

		await waitForPair();
		const res = splitMessage(readPair(workDir).response);
		// The chunk that arrived before the failure is preserved.
		expect(res.body.toString("utf8")).toContain('"delta":"a"');
		expect(res.body.toString("utf8")).toContain("[error: boom]");
	});

	it("logs an error marker when the response stream fails with undefined", async () => {
		useOverrideDir(workDir);
		const encoder = new TextEncoder();
		let pulls = 0;
		const source = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulls++;
				if (pulls === 1) {
					controller.enqueue(encoder.encode('data: {"delta":"a"}\n\n'));
				} else {
					// Legal per the Streams API: erroring without a reason makes
					// pending reads reject with undefined.
					controller.error();
				}
			},
		});
		const wrapped = withRawHttpLogging(async () => new Response(source, { status: 200 }), {
			provider: "test",
			model: "m",
		});

		const response = await wrapped!("https://api.example.com/v1/chat", {
			method: "POST",
			body: "{}",
		});
		const reader = response.body!.getReader();
		await reader.read();
		// The consumer sees the stream fail, with an undefined rejection.
		await expect(reader.read()).rejects.toBeUndefined();

		await waitForPair();
		const res = splitMessage(readPair(workDir).response);
		expect(res.body.toString("utf8")).toContain('"delta":"a"');
		// The failure must not be logged as a clean completion.
		expect(res.body.toString("utf8")).toContain("[error: undefined]");
	});

	it("does not mutate or break a frozen RequestInit with a stream body", async () => {
		useOverrideDir(workDir);
		let received: string | undefined;
		const underlying: typeof globalThis.fetch = async (_input, init) => {
			received =
				init?.body instanceof ReadableStream
					? await new Response(init.body).text()
					: String(init?.body);
			return new Response("ok");
		};
		const wrapped = withRawHttpLogging(underlying, { provider: "test", model: "m" });

		const init = Object.freeze({ method: "POST", body: sseStream(["request-bytes"]) });
		const response = await wrapped!("https://api.example.com/", init);
		expect(await response.text()).toBe("ok");
		// The underlying fetch received a readable copy of the stream body.
		expect(received).toBe("request-bytes");

		await waitForPair();
		const loggedRequest = splitMessage(readPair(workDir).request);
		expect(loggedRequest.body.toString("utf8")).toBe("request-bytes");
	});

	it("logs the bytes sent on the wire, not a live view of the caller's buffer", async () => {
		useOverrideDir(workDir);
		const backing = new Uint8Array([0xaa, 1, 2, 0xbb]);
		const body = backing.subarray(1, 3);
		let wireBytes: number[] | undefined;
		const underlying: typeof globalThis.fetch = async (_input, init) => {
			// Snapshot the bytes exactly as the delegate sends them...
			wireBytes = [...(init?.body as Uint8Array)];
			// ...then mutate the caller's backing buffer, as later request
			// processing may. The log must reflect the sent bytes, not this
			// later state — a capture that retained a live view of the shared
			// buffer instead of copying would record 9s here.
			backing.fill(9);
			return new Response("ok");
		};
		const wrapped = withRawHttpLogging(underlying, { provider: "test", model: "m" });

		const response = await wrapped!("https://api.example.com/upload", {
			method: "POST",
			body,
		});
		expect(await response.text()).toBe("ok");
		// The delegate received the original view over the selected range.
		expect(wireBytes).toEqual([1, 2]);

		await waitForPair();
		const loggedRequest = splitMessage(readPair(workDir).request);
		// The logged body is identical to the bytes modeled as sent.
		expect([...loggedRequest.body]).toEqual(wireBytes);
	});

	it("passes through a bodyful keepalive Request when stream capture is incompatible", async () => {
		useOverrideDir(workDir);
		let received: string | undefined;
		const underlying: typeof globalThis.fetch = async (input) => {
			received = await (input as Request).text();
			return new Response("ok");
		};
		const wrapped = withRawHttpLogging(underlying, { provider: "test", model: "m" });
		const request = new Request("https://api.example.com/upload", {
			method: "POST",
			body: "request-bytes",
			keepalive: true,
		});

		const response = await wrapped!(request);
		expect(await response.text()).toBe("ok");
		expect(received).toBe("request-bytes");

		await waitForPair();
		const loggedRequest = splitMessage(readPair(workDir).request);
		expect(loggedRequest.head).toContain("POST /upload HTTP/1.1");
		// The request remains usable, but its body is replaced with a marker
		// because a keepalive Request cannot be safely rewritten with a
		// streaming capture body.
		expect(loggedRequest.body.toString("utf8")).toContain("[body omitted:");
	});

	it.each([
		["URLSearchParams", () => new URLSearchParams({ prompt: "hello" })],
		["Blob", () => new Blob(["hello"])],
		[
			"FormData",
			() => {
				const body = new FormData();
				body.set("prompt", "hello");
				return body;
			},
		],
	])("marks an uncaptured %s body instead of logging it as empty", async (_name, createBody) => {
		useOverrideDir(workDir);
		const body = createBody();
		let received: BodyInit | null | undefined;
		const underlying: typeof globalThis.fetch = async (_input, init) => {
			received = init?.body;
			return new Response("ok");
		};
		const wrapped = withRawHttpLogging(underlying, { provider: "test", model: "m" });

		const response = await wrapped!("https://api.example.com/upload", { method: "POST", body });
		expect(await response.text()).toBe("ok");
		expect(received).toBe(body);

		await waitForPair();
		const loggedRequest = splitMessage(readPair(workDir).request);
		expect(loggedRequest.body.toString("utf8")).toContain("[body omitted:");
	});

	it("logs partial request bytes plus an error marker when the upload stream fails", async () => {
		useOverrideDir(workDir);
		const encoder = new TextEncoder();
		let pulls = 0;
		const source = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulls++;
				if (pulls === 1) {
					controller.enqueue(encoder.encode("request-chunk"));
				} else {
					controller.error(new Error("upload failed"));
				}
			},
		});
		const underlying: typeof globalThis.fetch = async (_input, init) => {
			if (!(init?.body instanceof ReadableStream)) {
				throw new Error("Expected a streaming request body");
			}
			const reader = init.body.getReader();
			await reader.read();
			await reader.read();
			return new Response("unreachable");
		};
		const wrapped = withRawHttpLogging(underlying, { provider: "test", model: "m" });

		await expect(
			wrapped!("https://api.example.com/upload", { method: "POST", body: source }),
		).rejects.toThrow("upload failed");

		await waitForPair();
		const pair = readPair(workDir);
		const loggedRequest = splitMessage(pair.request);
		expect(loggedRequest.body.toString("utf8")).toContain("request-chunk");
		expect(loggedRequest.body.toString("utf8")).toContain("[error: upload failed]");
		expect(splitMessage(pair.response).body.toString("utf8")).toContain("[error: upload failed]");
	});

	it("logs an error marker when the upload stream fails with undefined", async () => {
		useOverrideDir(workDir);
		const encoder = new TextEncoder();
		let pulls = 0;
		const source = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulls++;
				if (pulls === 1) {
					controller.enqueue(encoder.encode("request-chunk"));
				} else {
					// Legal per the Streams API: erroring without a reason makes
					// pending reads reject with undefined.
					controller.error();
				}
			},
		});
		const underlying: typeof globalThis.fetch = async (_input, init) => {
			if (!(init?.body instanceof ReadableStream)) {
				throw new Error("Expected a streaming request body");
			}
			const reader = init.body.getReader();
			await reader.read();
			await reader.read();
			return new Response("unreachable");
		};
		const wrapped = withRawHttpLogging(underlying, { provider: "test", model: "m" });

		// The upload failure propagates to the caller as an undefined rejection.
		await expect(
			wrapped!("https://api.example.com/upload", { method: "POST", body: source }),
		).rejects.toBeUndefined();

		await waitForPair();
		const pair = readPair(workDir);
		const loggedRequest = splitMessage(pair.request);
		expect(loggedRequest.body.toString("utf8")).toContain("request-chunk");
		// The failure must not be logged as a clean completion.
		expect(loggedRequest.body.toString("utf8")).toContain("[error: undefined]");
		expect(splitMessage(pair.response).body.toString("utf8")).toContain("[error: undefined]");
	});

	it("publishes a request marker when fetch rejects without consuming a stream body", async () => {
		useOverrideDir(workDir);
		const underlying: typeof globalThis.fetch = async () => {
			throw new Error("connection refused before upload");
		};
		const wrapped = withRawHttpLogging(underlying, { provider: "test", model: "m" });

		await expect(
			wrapped!("https://api.example.com/upload", {
				method: "POST",
				body: sseStream(["request-bytes"]),
			}),
		).rejects.toThrow("connection refused before upload");

		await waitForPair();
		const loggedRequest = splitMessage(readPair(workDir).request);
		expect(loggedRequest.body.toString("utf8")).toContain("[body omitted:");
	});

	it("captures a bodyful Request via pass-through: cancellation propagates, no runahead", async () => {
		useOverrideDir(workDir);
		const encoder = new TextEncoder();
		let sourceCancelled = false;
		let produced = 0;
		const bodyStream = new ReadableStream<Uint8Array>({
			pull(controller) {
				produced++;
				if (produced <= 100) {
					controller.enqueue(encoder.encode(`chunk${produced}\n`));
				}
			},
			cancel() {
				sourceCancelled = true;
			},
		});
		// The underlying fetch reads one chunk of the upload, then cancels.
		const underlying: typeof globalThis.fetch = async (input) => {
			const reader = (input as Request).body!.getReader();
			await reader.read();
			await reader.cancel();
			return new Response("ok");
		};
		const wrapped = withRawHttpLogging(underlying, { provider: "test", model: "m" });

		const request = new Request("https://api.example.com/upload", {
			method: "POST",
			body: bodyStream,
			duplex: "half",
		});
		const response = await wrapped!(request);
		expect(await response.text()).toBe("ok");

		// Cancellation flowed through the recording pass-through to the source,
		// which never produced beyond a handful of chunks.
		expect(sourceCancelled).toBe(true);
		expect(produced).toBeLessThanOrEqual(5);

		await waitForPair();
		const loggedRequest = splitMessage(readPair(workDir).request);
		expect(loggedRequest.head).toContain("POST /upload HTTP/1.1");
		expect(loggedRequest.body.toString("utf8")).toContain("chunk1");
		expect(loggedRequest.body.toString("utf8")).not.toContain("chunk100");
		expect(loggedRequest.body.toString("utf8")).toContain("[error: stream cancelled by consumer]");
	});

	it("preserves response url, redirected, and type metadata", async () => {
		useOverrideDir(workDir);
		const network = new Response(sseStream(["data: [DONE]\n\n"]), { status: 200 });
		// Simulate the metadata a real fetch response carries.
		Object.defineProperty(network, "url", { value: "https://api.example.com/v1/chat" });
		Object.defineProperty(network, "redirected", { value: true });
		Object.defineProperty(network, "type", { value: "cors" });
		const wrapped = withRawHttpLogging(async () => network, { provider: "test", model: "m" });

		const response = await wrapped!("https://api.example.com/v1/chat", {
			method: "POST",
			body: "{}",
		});
		expect(response.url).toBe("https://api.example.com/v1/chat");
		expect(response.redirected).toBe(true);
		expect(response.type).toBe("cors");
		expect(response.status).toBe(200);
		await response.text();
		await waitForPair();
	});

	it("survives logging failures without breaking the response", async () => {
		const blocker = join(workDir, "blocker");
		writeFileSync(blocker, "x");
		useOverrideDir(join(blocker, "impossible"));
		// mkdirSync fails → wrapper disabled entirely.
		expect(withRawHttpLogging(undefined, { provider: "test", model: "m" })).toBeUndefined();
	});
});
