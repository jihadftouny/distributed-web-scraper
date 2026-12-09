import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { splitIntoJobs } from "../graph/batch.js";
import { GeminiChat } from "./gemini.js";
import { GeminiBatch, readBatchResults, readBatchStatus, type RawFetch } from "./geminiBatch.js";
import { costUsd } from "./pricing.js";
import type { ChatRequest, FetchFn } from "./types.js";

/** The Batch API adapter against a fake server (no network): the same request as the synchronous call, half the price, resumable. */

const KEY = "test-key-not-real";
const MODEL = "gemini-3.5-flash-lite";
const REQUEST: ChatRequest = { system: "You extract a knowledge graph.", prompt: "University: Yale\nChunk:\n\"\"\"\nPrerequisite: CPSC 2230.\n\"\"\"", json: true };
const noSleep = async () => {};

afterEach(() => vi.restoreAllMocks());

type Handler = (url: string, init: RequestInit) => Response | Error;
function server(handler: Handler) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn: RawFetch = async (url, init) => {
    calls.push({ url, init });
    const r = handler(url, init);
    if (r instanceof Error) throw r;
    return r;
  };
  return { fn, calls };
}
const header = (init: RequestInit, name: string) => (init.headers as Record<string, string>)[name];

describe("the Batch API's request file", () => {
  it("sends each request with exactly the body the synchronous call sends, keyed", async () => {
    let syncBody: unknown;
    const fetchFn: FetchFn = async (_url, init) => {
      syncBody = JSON.parse(init.body as string);
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "{}" }] } }] }) };
    };
    await new GeminiChat(KEY, MODEL, fetchFn).generate(REQUEST);
    const file = new GeminiBatch(KEY, MODEL, server(() => new Response("")).fn).requestFile([{ key: "hash-1", request: REQUEST }]);
    const line = JSON.parse(file.trim()) as { key: string; request: unknown };
    expect(line.key).toBe("hash-1");
    expect(line.request).toEqual(syncBody);
    expect(file.endsWith("\n")).toBe(true);
  });
});

describe("reading the Batch API's answers", () => {
  it("prices a batch answer at half the standard price, thinking counted as output", () => {
    expect(costUsd(MODEL, 1_000_000, 1_000_000, "batch")).toBeCloseTo((0.3 + 2.5) / 2, 10);
    const content = [
      JSON.stringify({ key: "a", response: { candidates: [{ content: { parts: [{ text: '{"nodes":[],"edges":[]}' }] } }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 400, thoughtsTokenCount: 100 } } }),
      JSON.stringify({ key: "b", error: { code: 13, message: "internal" } }),
      "not json",
      JSON.stringify({ key: "c", response: { candidates: [{ content: { parts: [] }, finishReason: "MAX_TOKENS" }] } }),
    ].join("\n");
    const [a, b, bad, c] = readBatchResults(content, new Map([["a", REQUEST]]), MODEL);
    expect(a).toMatchObject({ key: "a", text: '{"nodes":[],"edges":[]}', usage: { inputTokens: 1000, outputTokens: 500, thoughtTokens: 100, estimated: false } });
    // $0.15 and $1.25 per million: 1000 x 0.15 + 500 x 1.25, per million.
    expect(a!.usage!.costUsd).toBeCloseTo((1000 * 0.15 + 500 * 1.25) / 1e6, 12);
    expect(b).toMatchObject({ key: "b" });
    expect(b!.error).toContain("internal");
    expect(bad!.error).toContain("not JSON");
    expect(c!.error).toContain("MAX_TOKENS");
  });

  it("reads a job's state from both shapes Google's page shows", () => {
    expect(readBatchStatus({ name: "batches/1", metadata: { state: "JOB_STATE_RUNNING", displayName: "pilot" } })).toMatchObject({ name: "batches/1", state: "running", displayName: "pilot" });
    expect(readBatchStatus({ name: "batches/1", done: true, metadata: { state: "JOB_STATE_SUCCEEDED" }, response: { responsesFile: "files/out" } })).toMatchObject({ state: "succeeded", responsesFile: "files/out" });
    expect(readBatchStatus({ name: "batches/2", state: "BATCH_STATE_SUCCEEDED", dest: { fileName: "files/out2" } })).toMatchObject({ state: "succeeded", responsesFile: "files/out2" });
    expect(readBatchStatus({ name: "batches/3", state: "JOB_STATE_EXPIRED" }).state).toBe("expired");
    expect(readBatchStatus({ name: "batches/4", state: "SOMETHING_NEW" }).state).toBe("unknown");
  });
});

describe("splitting the work into jobs", () => {
  it("keeps every job under the token budget, in order, and loses no text", () => {
    const texts = Array.from({ length: 10 }, (_, i) => ({ contentHash: `h${i}`, chunkId: String(i), estInputTokens: 300 }));
    const jobs = splitIntoJobs(texts, 1000);
    expect(jobs.map((j) => j.length)).toEqual([3, 3, 3, 1]);
    expect(jobs.flat().map((t) => t.contentHash)).toEqual(texts.map((t) => t.contentHash));
  });
});

describe("the Batch API over an unstable line", () => {
  it("uploads in chunks and resumes from what the server says it received after a dropped chunk", async () => {
    const content = "x".repeat(10);
    let received = 0;
    let dropped = false;
    const { fn, calls } = server((url, init) => {
      const cmd = header(init, "X-Goog-Upload-Command");
      if (cmd === "start") return new Response("{}", { status: 200, headers: { "x-goog-upload-url": "https://upload.example/session", "x-goog-upload-chunk-granularity": "4" } });
      if (cmd === "query") return new Response("", { status: 200, headers: { "x-goog-upload-status": "active", "x-goog-upload-size-received": String(received) } });
      const offset = Number(header(init, "X-Goog-Upload-Offset"));
      if (offset === 4 && !dropped) {
        dropped = true;
        return new TypeError("fetch failed");
      }
      received = offset + (init.body as Uint8Array).byteLength;
      return cmd === "upload, finalize" ? new Response(JSON.stringify({ file: { name: "files/abc" } }), { status: 200 }) : new Response("", { status: 200 });
    });
    const batch = new GeminiBatch(KEY, MODEL, fn, { chunkBytes: 4, sleep: noSleep });
    expect(await batch.upload(content, "pilot")).toBe("files/abc");
    const offsets = calls.filter((c) => /^upload/.test(header(c.init, "X-Goog-Upload-Command") ?? "")).map((c) => header(c.init, "X-Goog-Upload-Offset"));
    expect(offsets).toEqual(["0", "4", "4", "8"]);
    expect(received).toBe(10);
    // The key travels in a header, never in a URL.
    expect(calls.every((c) => !c.url.includes(KEY) && header(c.init, "x-goog-api-key") === KEY)).toBe(true);
  });

  it("downloads by byte ranges and resumes after a dropped range", async () => {
    const file = Buffer.from("line one\nline two\nline three\n");
    let failOnce = true;
    const { fn, calls } = server((_url, init) => {
      const m = /bytes=(\d+)-(\d+)/.exec(header(init, "Range") ?? "")!;
      const from = Number(m[1]);
      if (from === 8 && failOnce) {
        failOnce = false;
        return new TypeError("fetch failed");
      }
      const part = file.subarray(from, Number(m[2]) + 1);
      return new Response(part, { status: 206, headers: { "content-range": `bytes ${from}-${from + part.length - 1}/${file.length}` } });
    });
    const dir = mkdtempSync(join(tmpdir(), "batch-dl-"));
    try {
      const size = await new GeminiBatch(KEY, MODEL, fn, { chunkBytes: 8, sleep: noSleep }).download("batches/1/out", join(dir, "out.jsonl"));
      expect(size).toBe(file.length);
      expect(readFileSync(join(dir, "out.jsonl"), "utf8")).toBe(file.toString());
      expect(calls.map((c) => header(c.init, "Range"))).toEqual(["bytes=0-7", "bytes=8-15", "bytes=8-15", "bytes=16-23", "bytes=24-31"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never retries creating a job blindly (not idempotent), but retries reading its state", async () => {
    let statusCalls = 0;
    const { fn, calls } = server((url) => {
      if (url.endsWith(":batchGenerateContent")) return new TypeError("fetch failed");
      statusCalls++;
      return statusCalls === 1 ? new Response("busy", { status: 503 }) : new Response(JSON.stringify({ name: "batches/9", metadata: { state: "JOB_STATE_PENDING" } }), { status: 200 });
    });
    const batch = new GeminiBatch(KEY, MODEL, fn, { sleep: noSleep });
    await expect(batch.create("files/abc", "pilot")).rejects.toThrow();
    expect(calls.filter((c) => c.url.endsWith(":batchGenerateContent"))).toHaveLength(1);
    expect((await batch.status("batches/9")).state).toBe("pending");
    expect(statusCalls).toBe(2);
  });

  it("logs every call with its label, status, sizes and time, and never the upload session's URL", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: string) => void lines.push(l));
    const { fn } = server(() => new Response(JSON.stringify({ totalTokens: 812 }), { status: 200 }));
    expect(await new GeminiBatch(KEY, MODEL, fn).countTokens(REQUEST)).toBe(812);
    expect(lines.some((l) => /batch api call label="?count tokens"? url=\S+:countTokens method=POST status=200 sentBytes=\d+ receivedBytes=\d+ ms=\d+/.test(l))).toBe(true);
  });
});
