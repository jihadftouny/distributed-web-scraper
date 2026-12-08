import { createHash } from "node:crypto";

import { estimateTokens } from "../rag/chunk.js";
import { normalize } from "./gemini.js";
import { writeFileSync } from "node:fs";

import { EMBEDDING_DIMENSIONS, type BatchChatModel, type BatchResult, type BatchStatus, type ChatModel, type ChatRequest, type EmbeddingModel, type ModelUsage } from "./types.js";

/**
 * The fake models: no network, no cost, the same answer every time. The tests
 * and a key-less run use them (MODEL_PROVIDER=fake).
 *
 * The fake embedding is a bag of words: each word (lower-cased, 3+ letters or
 * any number) adds 1 at a position picked by its hash. Two texts sharing
 * words point the same way, so a search over fake vectors still finds the
 * chunk that shares the question's words: enough to test the pipeline,
 * never a measure of quality.
 */
export function fakeVector(text: string): number[] {
  const vector: number[] = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const word of text.toLowerCase().match(/[a-z]{3,}|\d+/g) ?? []) {
    const slot = createHash("sha1").update(word).digest().readUInt32BE(0) % EMBEDDING_DIMENSIONS;
    vector[slot]! += 1;
  }
  if (!vector.some((x) => x !== 0)) vector[0] = 1;
  return normalize(vector);
}

function usage(model: string, kind: "embed" | "generate", items: number, inputTokens: number, outputTokens: number): ModelUsage {
  return { provider: "fake", model, kind, items, inputTokens, outputTokens, estimated: true, costUsd: 0, durationMs: 0 };
}

export class FakeEmbeddings implements EmbeddingModel {
  readonly provider = "fake";
  /** Every text this model was asked to embed, in order (the tests count cache misses with it). */
  readonly calls: string[][] = [];

  constructor(readonly model = "fake-embedding") {}

  async embed(texts: string[]): Promise<{ vectors: number[][]; usage: ModelUsage }> {
    this.calls.push(texts);
    return { vectors: texts.map(fakeVector), usage: usage(this.model, "embed", texts.length, texts.reduce((n, t) => n + estimateTokens(t), 0), 0) };
  }
}

/**
 * The fake chat model. By default it answers like the real prompt asks:
 * JSON citing source [1] with the first sentence of that source, or a
 * refusal when the prompt holds no sources. A test can script the answer.
 */
export class FakeChat implements ChatModel {
  readonly provider = "fake";
  readonly requests: ChatRequest[] = [];

  constructor(
    private readonly script?: (request: ChatRequest) => string,
    readonly model = "fake-chat",
  ) {}

  async generate(request: ChatRequest): Promise<{ text: string; usage: ModelUsage }> {
    this.requests.push(request);
    const text = this.script ? this.script(request) : defaultAnswer(request.prompt);
    return { text, usage: usage(this.model, "generate", 1, estimateTokens(request.system + request.prompt), estimateTokens(text)) };
  }
}

function defaultAnswer(prompt: string): string {
  const first = /\[1\][^\n]*\n([\s\S]*?)(?:\n\[2\]|\n---|$)/.exec(prompt);
  if (!first) return JSON.stringify({ refused: true, answer: "", citations: [] });
  const body = first[1]!.split("\n").filter((l) => l.trim() !== "" && !/^(URL|Title):/i.test(l));
  const snippet = (body[1] ?? body[0] ?? "").slice(0, 120);
  return JSON.stringify({ refused: false, answer: `From the sources: ${snippet} [1]`, citations: [{ source: 1, snippet }] });
}

/**
 * The fake Batch API: no network, every job succeeds at once. It answers each
 * request with `script` (the same function a FakeChat takes), so a test can
 * send one text through the synchronous path and through the batch path and
 * compare what is stored. `failKeys` answer with an error line instead.
 */
export class FakeBatch implements BatchChatModel {
  readonly provider = "fake";
  readonly files = new Map<string, string>();
  readonly jobs = new Map<string, BatchStatus>();
  /** Jobs started (the tests check a resumed run starts no second one). */
  created = 0;
  /** Job and file names unique across instances (the database keeps them unique). */
  private readonly prefix = createHash("sha1").update(String(Math.random())).digest("hex").slice(0, 8);

  constructor(
    private readonly script: (request: ChatRequest) => string = (r) => defaultAnswer(r.prompt),
    readonly model = "fake-chat",
    readonly failKeys: ReadonlySet<string> = new Set(),
  ) {}

  requestFile(requests: { key: string; request: ChatRequest }[]): string {
    return requests.map((r) => JSON.stringify({ key: r.key, request: r.request })).join("\n") + "\n";
  }

  async upload(content: string, displayName?: string): Promise<string> {
    void displayName;
    const name = `files/fake-${this.prefix}-${this.files.size + 1}`;
    this.files.set(name, content);
    return name;
  }

  async create(fileName: string, displayName: string): Promise<string> {
    this.created++;
    const name = `batches/fake-${this.prefix}-${this.created}`;
    const lines = (this.files.get(fileName) ?? "").split("\n").filter((l) => l.trim() !== "");
    const out = lines.map((l) => {
      const { key, request } = JSON.parse(l) as { key: string; request: ChatRequest };
      return this.failKeys.has(key) ? JSON.stringify({ key, error: { code: 500, message: "fake failure" } }) : JSON.stringify({ key, text: this.script(request) });
    });
    this.files.set(`${name}/responses`, out.join("\n") + "\n");
    this.jobs.set(name, { name, displayName, state: "succeeded", rawState: "JOB_STATE_SUCCEEDED", responsesFile: `${name}/responses` });
    return name;
  }

  async findByDisplayName(displayName: string): Promise<BatchStatus | null> {
    return [...this.jobs.values()].find((j) => j.displayName === displayName) ?? null;
  }

  async status(name: string): Promise<BatchStatus> {
    const job = this.jobs.get(name);
    if (!job) throw new Error(`no fake batch ${name}`);
    return job;
  }

  async download(responsesFile: string, toPath: string): Promise<number> {
    const content = this.files.get(responsesFile) ?? "";
    writeFileSync(toPath, content);
    return Buffer.byteLength(content);
  }

  parseResults(content: string, requests: Map<string, ChatRequest>): BatchResult[] {
    return content
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => {
        const o = JSON.parse(l) as { key: string; text?: string; error?: unknown };
        if (o.error) return { key: o.key, error: JSON.stringify(o.error) };
        const r = requests.get(o.key) ?? { system: "", prompt: "" };
        return { key: o.key, text: o.text!, usage: usage(this.model, "generate", 1, estimateTokens(r.system + r.prompt), estimateTokens(o.text!)) };
      });
  }

  async countTokens(request: ChatRequest): Promise<number> {
    return estimateTokens(request.system + request.prompt);
  }
}
