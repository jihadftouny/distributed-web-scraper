import { afterEach, describe, expect, it, vi } from "vitest";

import { FakeChat, FakeEmbeddings, fakeVector } from "./fake.js";
import { GeminiChat, GeminiEmbeddings } from "./gemini.js";
import { createChatModel, createEmbeddingModel, createExtractModel, createJudgeModel, extractModelName, modelSettings, modelsConfigured } from "./index.js";
import { costUsd } from "./pricing.js";
import { EMBEDDING_DIMENSIONS, ModelCallError, type FetchFn } from "./types.js";

/** ADR-024: one interface, the provider by a setting; the Gemini adapter tested against a fake server (no network). */

const KEY = "test-key-not-real";

function fakeFetch(handler: (url: string, body: Record<string, unknown>, headers: Record<string, string>) => { status: number; body: unknown; headers?: Record<string, string> }) {
  const calls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
  const fn: FetchFn = async (url, init) => {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    calls.push({ url, body, headers: init.headers });
    const answer = handler(url, body, init.headers);
    return { ok: answer.status < 300, status: answer.status, headers: { get: (n: string) => answer.headers?.[n.toLowerCase()] ?? null }, text: async () => JSON.stringify(answer.body) };
  };
  return { fn, calls };
}

afterEach(() => vi.restoreAllMocks());

describe("settings", () => {
  it("defaults to Gemini with gemini-embedding-001 and gemini-3.5-flash-lite", () => {
    expect(modelSettings({})).toMatchObject({ MODEL_PROVIDER: "gemini", EMBEDDING_PROVIDER: "gemini", GEMINI_EMBEDDING_MODEL: "gemini-embedding-001", GEMINI_CHAT_MODEL: "gemini-3.5-flash-lite" });
  });

  it("leaves extraction's thinking at the model's default unless GEMINI_EXTRACT_THINKING=lowest", () => {
    expect(modelSettings({}).GEMINI_EXTRACT_THINKING).toBe("default");
    expect(modelSettings({ GEMINI_EXTRACT_THINKING: "lowest" }).GEMINI_EXTRACT_THINKING).toBe("lowest");
    expect(() => modelSettings({ GEMINI_EXTRACT_THINKING: "off" })).toThrow(/GEMINI_EXTRACT_THINKING/);
  });

  it("extracts with prompt version 1 unless GEMINI_EXTRACT_PROMPT=2 or 3", () => {
    expect(modelSettings({}).GEMINI_EXTRACT_PROMPT).toBe(1);
    expect(modelSettings({ GEMINI_EXTRACT_PROMPT: "2" }).GEMINI_EXTRACT_PROMPT).toBe(2);
    expect(modelSettings({ GEMINI_EXTRACT_PROMPT: "3" }).GEMINI_EXTRACT_PROMPT).toBe(3);
    expect(() => modelSettings({ GEMINI_EXTRACT_PROMPT: "4" })).toThrow(/GEMINI_EXTRACT_PROMPT/);
  });

  it("extracts with the chat model unless GEMINI_EXTRACT_MODEL names another (answers and the judge unchanged)", () => {
    expect(modelSettings({}).GEMINI_EXTRACT_MODEL).toBeUndefined();
    expect(extractModelName(modelSettings({}))).toBe("gemini-3.5-flash-lite");
    expect(createExtractModel(modelSettings({ GEMINI_API_KEY: KEY })).model).toBe("gemini-3.5-flash-lite");
    const cheap = modelSettings({ GEMINI_API_KEY: KEY, GEMINI_EXTRACT_MODEL: "gemini-2.5-flash-lite" });
    expect(extractModelName(cheap)).toBe("gemini-2.5-flash-lite");
    expect(createExtractModel(cheap).model).toBe("gemini-2.5-flash-lite");
    expect(createChatModel(cheap).model).toBe("gemini-3.5-flash-lite");
    expect(createJudgeModel(cheap).model).toBe("gemini-3.8-flash");
    expect(costUsd("gemini-2.5-flash-lite", 1_000_000, 1_000_000)).toBeCloseTo(0.5, 6);
    expect(costUsd("gemini-3.1-flash-lite", 1_000_000, 1_000_000)).toBeCloseTo(1.75, 6);
  });

  it("needs a key for Gemini, and says which variable without showing any value", () => {
    expect(modelsConfigured(modelSettings({}))).toBe(false);
    expect(modelsConfigured(modelSettings({ MODEL_PROVIDER: "fake", EMBEDDING_PROVIDER: "fake" }))).toBe(true);
    expect(() => createEmbeddingModel(modelSettings({}))).toThrow(/GEMINI_API_KEY is not set/);
  });

  it("switches provider with one setting", () => {
    expect(createEmbeddingModel(modelSettings({ EMBEDDING_PROVIDER: "fake" }))).toBeInstanceOf(FakeEmbeddings);
    expect(createChatModel(modelSettings({ MODEL_PROVIDER: "fake" }))).toBeInstanceOf(FakeChat);
    expect(createEmbeddingModel(modelSettings({ GEMINI_API_KEY: KEY }))).toBeInstanceOf(GeminiEmbeddings);
    expect(() => modelSettings({ MODEL_PROVIDER: "someone-else" })).toThrow(/MODEL_PROVIDER/);
  });
});

describe("Gemini embeddings", () => {
  it("asks for 1,536 numbers with the right task type, the key in a header (never the URL), and returns unit vectors", async () => {
    const { fn, calls } = fakeFetch(() => ({ status: 200, body: { embeddings: [{ values: new Array(EMBEDDING_DIMENSIONS).fill(2) }, { values: new Array(EMBEDDING_DIMENSIONS).fill(1) }] } }));
    const model = new GeminiEmbeddings(KEY, "gemini-embedding-001", fn);
    const { vectors, usage } = await model.embed(["chunk one", "chunk two"], "document");
    expect(calls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents");
    expect(calls[0]!.url).not.toContain(KEY);
    expect(calls[0]!.headers["x-goog-api-key"]).toBe(KEY);
    const requests = calls[0]!.body.requests as { taskType: string; outputDimensionality: number }[];
    expect(requests.map((r) => [r.taskType, r.outputDimensionality])).toEqual([
      ["RETRIEVAL_DOCUMENT", 1536],
      ["RETRIEVAL_DOCUMENT", 1536],
    ]);
    expect(Math.hypot(...vectors[0]!)).toBeCloseTo(1, 6);
    expect(usage).toMatchObject({ provider: "gemini", kind: "embed", items: 2, estimated: true });
  });

  it("uses the query task type for questions", async () => {
    const { fn, calls } = fakeFetch(() => ({ status: 200, body: { embeddings: [{ values: new Array(EMBEDDING_DIMENSIONS).fill(1) }] } }));
    await new GeminiEmbeddings(KEY, "gemini-embedding-001", fn).embed(["a question"], "query");
    expect((calls[0]!.body.requests as { taskType: string }[])[0]!.taskType).toBe("RETRIEVAL_QUERY");
  });

  it("turns a 429 into a ModelCallError carrying the status and Retry-After (the queue's retry rule reads them)", async () => {
    const { fn } = fakeFetch(() => ({ status: 429, body: { error: { message: "quota" } }, headers: { "retry-after": "7" } }));
    const error = await new GeminiEmbeddings(KEY, "gemini-embedding-001", fn).embed(["x"], "document").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModelCallError);
    expect((error as ModelCallError).info).toEqual({ status: 429, retryAfterMs: 7000 });
  });

  it("logs each call: URL, status, sizes and time", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    const { fn } = fakeFetch(() => ({ status: 200, body: { embeddings: [{ values: new Array(EMBEDDING_DIMENSIONS).fill(1) }] } }));
    await new GeminiEmbeddings(KEY, "gemini-embedding-001", fn).embed(["x"], "document");
    expect(lines.some((l) => /\[models\] model call url=https:\/\/generativelanguage\.googleapis\.com\/\S+ status=200 sentBytes=\d+ receivedBytes=\d+ ms=\d+/.test(l))).toBe(true);
    expect(lines.join("\n")).not.toContain(KEY);
  });
});

describe("Gemini chat", () => {
  it("sends the system rules and the prompt, asks for JSON, and counts thinking as output", async () => {
    const { fn, calls } = fakeFetch(() => ({
      status: 200,
      body: { candidates: [{ content: { parts: [{ text: "thinking...", thought: true }, { text: '{"refused":true}' }] } }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 50, thoughtsTokenCount: 30 } },
    }));
    const { text, usage } = await new GeminiChat(KEY, "gemini-3.5-flash-lite", fn).generate({ system: "rules", prompt: "question", json: true });
    expect(calls[0]!.url).toMatch(/gemini-3\.5-flash-lite:generateContent$/);
    expect(calls[0]!.body).toMatchObject({ systemInstruction: { parts: [{ text: "rules" }] }, generationConfig: { temperature: 0, responseMimeType: "application/json" } });
    expect(text).toBe('{"refused":true}');
    expect(usage).toMatchObject({ inputTokens: 1000, outputTokens: 80, estimated: false });
    // $0.30 per million in, $2.50 per million out (Google's page, Dec 7): 1000 * 0.30/1e6 + 80 * 2.50/1e6.
    expect(usage.costUsd).toBeCloseTo(0.0003 + 0.0002, 10);
    expect(usage.thoughtTokens).toBe(30);
    // No thinking setting asked for: none is sent (the model's own default).
    expect((calls[0]!.body.generationConfig as Record<string, unknown>).thinkingConfig).toBeUndefined();
  });

  it("sends the lowest thinking level only when the request asks for it (MINIMAL, or LOW where the model has no MINIMAL)", async () => {
    const reply = () => ({ status: 200, body: { candidates: [{ content: { parts: [{ text: "{}" }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 } } });
    const { fn, calls } = fakeFetch(reply);
    await new GeminiChat(KEY, "gemini-3.5-flash-lite", fn).generate({ system: "s", prompt: "p", json: true, lowestThinking: true });
    await new GeminiChat(KEY, "gemini-3.5-flash-lite", fn).generate({ system: "s", prompt: "p", json: true, lowestThinking: false });
    await new GeminiChat(KEY, "gemini-3.8-flash", fn).generate({ system: "s", prompt: "p", lowestThinking: true });
    expect(calls[0]!.body.generationConfig).toMatchObject({ thinkingConfig: { thinkingLevel: "MINIMAL" } });
    expect((calls[1]!.body.generationConfig as Record<string, unknown>).thinkingConfig).toBeUndefined();
    expect(calls[2]!.body.generationConfig).toMatchObject({ thinkingConfig: { thinkingLevel: "LOW" } });
  });
});

describe("pricing and the fake", () => {
  it("prices gemini-embedding-001 at $0.15 per million tokens", () => {
    expect(costUsd("gemini-embedding-001", 1_000_000, 0)).toBeCloseTo(0.15, 10);
    expect(costUsd("fake-embedding", 1_000_000, 0)).toBe(0);
  });

  it("gives texts sharing words closer fake vectors than unrelated texts", () => {
    const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i]!, 0);
    const q = fakeVector("machine learning prerequisites");
    expect(dot(q, fakeVector("Machine learning requires linear algebra; prerequisites listed."))).toBeGreaterThan(dot(q, fakeVector("Medieval poetry in translation")));
  });
});

describe("the judge (ADR-026, point 4)", () => {
  it("is Gemini 3.8 Flash by default, a different model from the one that answers", () => {
    const settings = modelSettings({ GEMINI_API_KEY: KEY });
    expect(settings.GEMINI_JUDGE_MODEL).toBe("gemini-3.8-flash");
    const judge = createJudgeModel(settings);
    expect(judge).toBeInstanceOf(GeminiChat);
    expect(judge.model).toBe("gemini-3.8-flash");
    expect(judge.model).not.toBe(createChatModel(settings).model);
  });

  it("refuses to judge with the model it grades, and runs fake without a key", () => {
    expect(() => createJudgeModel(modelSettings({ GEMINI_API_KEY: KEY, GEMINI_JUDGE_MODEL: "gemini-3.5-flash-lite" }))).toThrow(/different model/);
    expect(createJudgeModel(modelSettings({ JUDGE_PROVIDER: "fake" }))).toBeInstanceOf(FakeChat);
  });
});
