import { describe, expect, it } from "vitest";

import { HEADLINE_MARKS, snippetHtml } from "./search.js";

const { start, stop } = HEADLINE_MARKS;

describe("snippetHtml: ts_headline's passage as safe HTML", () => {
  it("wraps each matched word in <mark> and puts the blocks' line breaks on one line", () => {
    expect(snippetHtml(`Intro to ${start}machine${stop} ${start}learning${stop}.\nWeekly labs.`)).toBe(
      "Intro to <mark>machine</mark> <mark>learning</mark>. Weekly labs.",
    );
  });

  it("escapes the page's own text, so markup in a course description can't run in the UI", () => {
    expect(snippetHtml(`<script>alert("x")</script> & ${start}AI${stop} <b>'s</b>`)).toBe(
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; <mark>AI</mark> &lt;b&gt;&#39;s&lt;/b&gt;",
    );
  });

  it("an empty passage stays empty", () => {
    expect(snippetHtml("")).toBe("");
  });
});
