import { describe, expect, it, vi } from "vitest";

import { FakeChat } from "../models/fake.js";
import type { Pool } from "../shared/db.js";
import { applyOrder, rerank, rerankPrompt, rerankSettings } from "./rerank.js";
import type { RetrievedChunk } from "./retrieve.js";

const chunk = (id: string, text = `text ${id}`): RetrievedChunk => ({ chunkId: id, site: "aub", documentKey: id, version: 1, url: `https://x/${id}`, title: `T${id}`, headingPath: [], text, contentHash: `h${id}`, vectorRank: null, keywordRank: null, score: 0 });

describe("bonus 1: re-ranking with Gemini", () => {
  it("runs in RAG mode only by default (ADR-035); gemini = both modes; off = none; 20 candidates and 700 characters a passage", () => {
    expect(rerankSettings({})).toEqual({ modes: ["rag"], candidates: 20, passageChars: 700 });
    expect(rerankSettings({ RERANK: "off" }).modes).toEqual([]);
    expect(rerankSettings({ RERANK: "gemini", RERANK_CANDIDATES: "16" })).toEqual({ modes: ["rag", "graph"], candidates: 16, passageChars: 700 });
    expect(() => rerankSettings({ RERANK: "local" })).toThrow(/rag, gemini or off/);
    expect(() => rerankSettings({ RERANK: "gemini", RERANK_CANDIDATES: "1" })).toThrow(/above 1/);
  });

  it("the prompt numbers the passages, cuts long ones and puts the question last", () => {
    const prompt = rerankPrompt("Who chairs it?", [chunk("1", "short"), chunk("2", "x".repeat(150))], 100);
    expect(prompt).toContain("[1] T1\nshort");
    expect(prompt).toContain(`[2] T2\n${"x".repeat(100)}...`);
    expect(prompt.endsWith("Question: Who chairs it?")).toBe(true);
  });

  it("applies the model's order, skips bad or repeated ids, fills from the search order, and keeps k", () => {
    const list = ["a", "b", "c", "d", "e"];
    expect(applyOrder(list, '{"order":[5,3,3,99,"x"]}', 3)).toEqual({ kept: ["e", "c", "a"], readable: true, listed: 2 });
    expect(applyOrder(list, "not json", 2)).toEqual({ kept: ["a", "b"], readable: false, listed: 0 });
  });

  it("one call: records its cost as 'rerank', keeps the best k and logs what moved in from beyond k", async () => {
    const params: unknown[][] = [];
    const pool = { query: (_sql: string, p: unknown[]) => (params.push(p), Promise.resolve({ rows: [] })) } as unknown as Pool;
    const chat = new FakeChat(() => JSON.stringify({ order: [4, 1, 2, 3] }), "fake-ranker");
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    try {
      const out = await rerank(pool, chat, "q?", [chunk("1"), chunk("2"), chunk("3"), chunk("4")], 2, { modes: ["rag"], candidates: 4, passageChars: 700 });
      expect(out.chunks.map((c) => c.chunkId)).toEqual(["4", "1"]);
      expect(out.costUsd).toBeGreaterThanOrEqual(0);
      expect(params[0]![0]).toBe("rerank");
      expect(lines.some((l) => /\[rerank\] reranked question=q\? model=fake-ranker candidates=4 k=2 listed=4 readable=true keptFromBeyondK=1 /.test(l))).toBe(true);
      // No more candidates than places: no call.
      const calls = chat.requests.length;
      await rerank(pool, chat, "q?", [chunk("1"), chunk("2")], 2, { modes: ["rag"], candidates: 4, passageChars: 700 });
      expect(chat.requests.length).toBe(calls);
    } finally {
      spy.mockRestore();
    }
  });
});
