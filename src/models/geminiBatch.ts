import { existsSync, renameSync, statSync, appendFileSync, writeFileSync } from "node:fs";

import { createLogger } from "../shared/logger.js";
import { BASE, generateContentBody, type GenerateContentResponse, readGenerateContentResponse } from "./gemini.js";
import type { BatchChatModel, BatchResult, BatchState, BatchStatus, ChatRequest } from "./types.js";

const log = createLogger("gemini-batch");

/**
 * Gemini's Batch API (aistudio.google.com/docs/batch-api, read Dec 8, 2026):
 * a JSONL file of {"key", "request"} lines is uploaded (the Files API,
 * resumable protocol), a job is started on it
 * (models/{model}:batchGenerateContent), its state is read until it is
 * JOB_STATE_SUCCEEDED, and the answers file is downloaded. Half the price of
 * the same calls made one by one; 24 h target, 48 h expiry; 2 GB a file.
 *
 * Every call is logged (no URL here holds the key: it travels in the
 * x-goog-api-key header; the upload session's URL is not logged at all).
 * The internet here is unstable, so: uploads go in chunks and resume from
 * what the server says it received; downloads go by byte ranges into a .part
 * file and resume from its size; reads (state, list, count) are retried with
 * backoff. Creating a job is the one call that is never retried blindly
 * (Google: "job creation is not idempotent"): after a failure the caller
 * looks the job up by its display name before creating it again.
 */
const UPLOAD_BASE = "https://generativelanguage.googleapis.com/upload/v1beta";
const DOWNLOAD_BASE = "https://generativelanguage.googleapis.com/download/v1beta";

export type RawFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface GeminiBatchOptions {
  /** Bytes per upload chunk and per download range (rounded to the server's granularity on upload). */
  chunkBytes?: number;
  timeoutMs?: number;
  /** Attempts for a retryable call (network, 429, 5xx) before giving up. */
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

const STATES: ReadonlySet<string> = new Set(["pending", "running", "succeeded", "failed", "cancelled", "expired"]);

/**
 * A batch job's state from Google's JSON (pure). The page shows two shapes
 * (an operation with metadata.state and response.responsesFile, and a batch
 * with state and dest.fileName), so both are read.
 */
export function readBatchStatus(raw: Record<string, unknown>): BatchStatus {
  const r = raw as {
    name?: string;
    displayName?: string;
    state?: string;
    done?: boolean;
    error?: unknown;
    batchStats?: Record<string, unknown>;
    metadata?: { state?: string; displayName?: string; batchStats?: Record<string, unknown>; output?: { responsesFile?: string }; name?: string };
    response?: { responsesFile?: string };
    output?: { responsesFile?: string };
    dest?: { fileName?: string; file_name?: string };
  };
  const rawState = r.metadata?.state ?? r.state ?? "UNKNOWN";
  const word = rawState.replace(/^(JOB|BATCH)_STATE_/, "").toLowerCase();
  const state: BatchState = STATES.has(word) ? (word as BatchState) : "unknown";
  const responsesFile = r.response?.responsesFile ?? r.metadata?.output?.responsesFile ?? r.output?.responsesFile ?? r.dest?.fileName ?? r.dest?.file_name;
  return {
    name: r.name ?? r.metadata?.name ?? "",
    ...(r.metadata?.displayName ?? r.displayName ? { displayName: r.metadata?.displayName ?? r.displayName } : {}),
    state,
    rawState,
    ...(responsesFile ? { responsesFile } : {}),
    ...(r.metadata?.batchStats ?? r.batchStats ? { stats: r.metadata?.batchStats ?? r.batchStats } : {}),
    ...(r.error ? { error: JSON.stringify(r.error).slice(0, 500) } : {}),
  };
}

/** The answers file read line by line (pure): text and usage at the batch price, or the error. */
export function readBatchResults(content: string, requests: Map<string, ChatRequest>, model: string): BatchResult[] {
  const out: BatchResult[] = [];
  for (const line of content.split("\n")) {
    if (line.trim() === "") continue;
    let o: { key?: string; metadata?: { key?: string }; response?: GenerateContentResponse; error?: unknown };
    try {
      o = JSON.parse(line) as typeof o;
    } catch {
      out.push({ key: "?", error: `a result line that is not JSON: ${line.slice(0, 200)}` });
      continue;
    }
    const key = o.key ?? o.metadata?.key ?? "?";
    if (o.error || !o.response) {
      out.push({ key, error: o.error ? JSON.stringify(o.error).slice(0, 500) : "a result line with neither response nor error" });
      continue;
    }
    try {
      const { text, usage } = readGenerateContentResponse(o.response, requests.get(key) ?? { system: "", prompt: "" }, model, 0, "batch");
      out.push({ key, text, usage });
    } catch (error) {
      out.push({ key, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return out;
}

const retryable = (status: number) => status === 429 || status === 408 || status >= 500;

export class GeminiBatch implements BatchChatModel {
  readonly provider = "gemini";
  private readonly chunkBytes: number;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly apiKey: string,
    readonly model: string,
    private readonly fetchFn: RawFetch = fetch,
    options: GeminiBatchOptions = {},
  ) {
    this.chunkBytes = options.chunkBytes ?? 8 * 1024 * 1024;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.maxAttempts = options.maxAttempts ?? 30;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  requestFile(requests: { key: string; request: ChatRequest }[]): string {
    return requests.map((r) => JSON.stringify({ key: r.key, request: generateContentBody(r.request, this.model) })).join("\n") + "\n";
  }

  /** One HTTP call, timed and logged; network errors become status 0. */
  private async once(label: string, url: string, init: RequestInit, logUrl = true): Promise<{ status: number; headers: Headers; body: Buffer; ms: number; error?: string }> {
    const startedAt = Date.now();
    try {
      const res = await this.fetchFn(url, { ...init, headers: { "x-goog-api-key": this.apiKey, ...(init.headers as Record<string, string>) }, signal: AbortSignal.timeout(this.timeoutMs) });
      const body = Buffer.from(await res.arrayBuffer());
      const ms = Date.now() - startedAt;
      const sent = typeof init.body === "string" ? Buffer.byteLength(init.body) : init.body instanceof Uint8Array ? init.body.byteLength : 0;
      log.info("batch api call", { label, ...(logUrl ? { url } : {}), method: init.method ?? "GET", status: res.status, sentBytes: sent, receivedBytes: body.length, ms });
      if (!res.ok) log.warn("batch api call refused", { label, status: res.status, detail: body.toString("utf8").slice(0, 300).replace(/\s+/g, " ") });
      return { status: res.status, headers: res.headers, body, ms };
    } catch (error) {
      const ms = Date.now() - startedAt;
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      log.warn("batch api call failed before an answer", { label, ...(logUrl ? { url } : {}), ms, error: message });
      return { status: 0, headers: new Headers(), body: Buffer.alloc(0), ms, error: message };
    }
  }

  /** A call that is safe to repeat: retried on network errors, 429 and 5xx with backoff (2 s doubling, at most 60 s). */
  private async retried(label: string, url: string, init: RequestInit): Promise<{ status: number; headers: Headers; body: Buffer }> {
    for (let attempt = 1; ; attempt++) {
      const r = await this.once(label, url, init);
      if (r.status !== 0 && !retryable(r.status)) return r;
      if (attempt >= this.maxAttempts) throw new Error(`${label}: gave up after ${attempt} attempts (last: ${r.status === 0 ? r.error : `HTTP ${r.status}`})`);
      const delay = Math.min(60_000, 2_000 * 2 ** (attempt - 1));
      log.info("batch api call: trying again", { label, attempt, delayMs: delay });
      await this.sleep(delay);
    }
  }

  private json(label: string, r: { status: number; body: Buffer }): Record<string, unknown> {
    if (r.status < 200 || r.status >= 300) throw new Error(`${label}: HTTP ${r.status}: ${r.body.toString("utf8").slice(0, 300)}`);
    return JSON.parse(r.body.toString("utf8")) as Record<string, unknown>;
  }

  async upload(content: string, displayName: string): Promise<string> {
    const bytes = Buffer.from(content, "utf8");
    const started = await this.retried("upload start", `${UPLOAD_BASE}/files`, {
      method: "POST",
      headers: {
        "X-Goog-Upload-Protocol": "resumable",
        "X-Goog-Upload-Command": "start",
        "X-Goog-Upload-Header-Content-Length": String(bytes.length),
        "X-Goog-Upload-Header-Content-Type": "application/jsonl",
        "content-type": "application/json",
      },
      body: JSON.stringify({ file: { display_name: displayName } }),
    });
    const session = started.headers.get("x-goog-upload-url");
    if (started.status !== 200 || !session) throw new Error(`upload start: HTTP ${started.status}, no upload URL`);
    const granularity = Number(started.headers.get("x-goog-upload-chunk-granularity") ?? 262_144) || 262_144;
    const chunk = Math.max(granularity, Math.floor(this.chunkBytes / granularity) * granularity);
    log.info("upload session opened", { displayName, bytes: bytes.length, chunkBytes: chunk });
    let offset = 0;
    for (let failures = 0; ; ) {
      const end = Math.min(bytes.length, offset + chunk);
      const last = end === bytes.length;
      const r = await this.once(
        "upload chunk",
        session,
        { method: "POST", headers: { "X-Goog-Upload-Command": last ? "upload, finalize" : "upload", "X-Goog-Upload-Offset": String(offset) }, body: bytes.subarray(offset, end) },
        false,
      );
      if (r.status === 200 && last) return this.fileName(r.body);
      if (r.status === 200) {
        offset = end;
        failures = 0;
        log.info("upload progress", { displayName, sentBytes: offset, totalBytes: bytes.length });
        continue;
      }
      if (r.status !== 0 && !retryable(r.status)) throw new Error(`upload chunk: HTTP ${r.status}: ${r.body.toString("utf8").slice(0, 300)}`);
      if (++failures >= this.maxAttempts) throw new Error(`upload: gave up after ${failures} failed chunks`);
      await this.sleep(Math.min(60_000, 2_000 * 2 ** (failures - 1)));
      // Ask the server how much it has, and go on from there (the resumable protocol's "query").
      const q = await this.once("upload query", session, { method: "POST", headers: { "X-Goog-Upload-Command": "query" } }, false);
      if (q.status === 200 && q.headers.get("x-goog-upload-status") === "final") return this.fileName(q.body);
      const received = Number(q.headers.get("x-goog-upload-size-received"));
      if (q.status === 200 && Number.isFinite(received)) offset = received;
      log.info("upload resumed", { displayName, offset, failures });
    }
  }

  private fileName(body: Buffer): string {
    const parsed = JSON.parse(body.toString("utf8")) as { file?: { name?: string; uri?: string } };
    const name = parsed.file?.name;
    if (!name) throw new Error(`upload finished without a file name: ${body.toString("utf8").slice(0, 200)}`);
    log.info("file uploaded", { file: name });
    return name;
  }

  async create(fileName: string, displayName: string): Promise<string> {
    const r = await this.once("create batch", `${BASE}/models/${this.model}:batchGenerateContent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ batch: { display_name: displayName, input_config: { file_name: fileName } } }),
    });
    const raw = this.json("create batch", r);
    const status = readBatchStatus(raw);
    log.info("batch created", { displayName, name: status.name, state: status.rawState, keys: Object.keys(raw).join(",") });
    if (!status.name) throw new Error(`create batch: no job name in ${JSON.stringify(raw).slice(0, 300)}`);
    return status.name;
  }

  async findByDisplayName(displayName: string): Promise<BatchStatus | null> {
    let pageToken = "";
    for (let page = 0; page < 20; page++) {
      const r = await this.retried("list batches", `${BASE}/batches?pageSize=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`, { method: "GET" });
      const raw = this.json("list batches", r) as { operations?: Record<string, unknown>[]; batches?: Record<string, unknown>[]; nextPageToken?: string };
      for (const item of [...(raw.operations ?? []), ...(raw.batches ?? [])]) {
        const s = readBatchStatus(item);
        if (s.displayName === displayName) return s;
      }
      if (!raw.nextPageToken) return null;
      pageToken = raw.nextPageToken;
    }
    return null;
  }

  async status(name: string): Promise<BatchStatus> {
    const raw = this.json("batch status", await this.retried("batch status", `${BASE}/${name}`, { method: "GET" }));
    return readBatchStatus(raw);
  }

  async download(responsesFile: string, toPath: string): Promise<number> {
    const part = `${toPath}.part`;
    if (!existsSync(part)) writeFileSync(part, "");
    const url = `${DOWNLOAD_BASE}/${responsesFile}:download?alt=media`;
    let total = Infinity;
    for (let failures = 0; ; ) {
      const offset = statSync(part).size;
      if (offset >= total) break;
      const r = await this.once("download range", url, { method: "GET", headers: { Range: `bytes=${offset}-${offset + this.chunkBytes - 1}` } });
      if (r.status === 206) {
        appendFileSync(part, r.body);
        const m = /\/(\d+)$/.exec(r.headers.get("content-range") ?? "");
        if (m) total = Number(m[1]);
        failures = 0;
        log.info("download progress", { file: responsesFile, bytes: offset + r.body.length, total: Number.isFinite(total) ? total : "unknown" });
        if (!m && r.body.length < this.chunkBytes) break;
        continue;
      }
      if (r.status === 200) {
        // The server ignored the range: this is the whole file.
        writeFileSync(part, r.body);
        break;
      }
      if (r.status === 416) break; // nothing left past the offset
      if (r.status !== 0 && !retryable(r.status)) throw new Error(`download: HTTP ${r.status}: ${r.body.toString("utf8").slice(0, 300)}`);
      if (++failures >= this.maxAttempts) throw new Error(`download: gave up after ${failures} failed ranges`);
      await this.sleep(Math.min(60_000, 2_000 * 2 ** (failures - 1)));
    }
    renameSync(part, toPath);
    const size = statSync(toPath).size;
    log.info("downloaded", { file: responsesFile, to: toPath, bytes: size });
    return size;
  }

  parseResults(content: string, requests: Map<string, ChatRequest>): BatchResult[] {
    return readBatchResults(content, requests, this.model);
  }

  async countTokens(request: ChatRequest): Promise<number> {
    const body = { generateContentRequest: { model: `models/${this.model}`, ...generateContentBody(request, this.model) } };
    const raw = this.json("count tokens", await this.retried("count tokens", `${BASE}/models/${this.model}:countTokens`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
    const total = Number((raw as { totalTokens?: number }).totalTokens);
    if (!Number.isFinite(total)) throw new Error(`count tokens: no totalTokens in ${JSON.stringify(raw).slice(0, 200)}`);
    return total;
  }
}
