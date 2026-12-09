import { createHash } from "node:crypto";

/**
 * Chunking (ADR-022): one document version in, the pieces questions are
 * answered from out. Pure: no database, no network, no logging.
 *
 * Setting 1 (the default):
 *   1. one course is one chunk;
 *   2. other pages split on their headings, whole blocks grouped together;
 *   3. anything still bigger than 500 tokens is cut into pieces of about 500,
 *      each starting with the last one or two sentences of the one before
 *      (a long course repeats its title line in each piece);
 *   4. tables stay whole, written as Markdown; a table over the ceiling is
 *      split by rows, the header row repeated, with a caption;
 *   5. nothing goes over 1,500 tokens.
 * Setting 2 (the comparison): the same rules with pieces of about 200 tokens.
 *
 * Every chunk starts with a context line (the document's title and its
 * heading path) so a piece still says what it is about on its own. The
 * chunk's hash (of its text) is the embedding cache's key.
 */

export type ChunkSetting = 1 | 2;

export interface ChunkRules {
  /** A piece is cut when it would grow past this (a ceiling, never a size to fill). */
  targetTokens: number;
  /** No chunk is ever bigger than this (Session 14 handbook §4.5). A table up to it stays whole. */
  maxTokens: number;
}

export const CHUNK_SETTINGS: Readonly<Record<ChunkSetting, ChunkRules>> = {
  1: { targetTokens: 500, maxTokens: 1_500 },
  2: { targetTokens: 200, maxTokens: 1_500 },
};

/** The blocks of a stored version (the export's shape). */
export interface SourceBlock {
  type: "heading" | "paragraph" | "list" | "table";
  level: number | null;
  text: string;
  header: string[] | null;
  rows: string[][] | null;
}

export interface ChunkSource {
  title: string;
  /** Set on a course document (Stanford, Yale): the whole course is one chunk when it fits. */
  courseCode: string | null;
  blocks: SourceBlock[];
}

export interface Chunk {
  position: number;
  headingPath: string[];
  /** The context line, a blank line, then the piece's content. This is what is embedded and shown. */
  text: string;
  tokenCount: number;
  contentHash: string;
}

/**
 * Tokens, estimated: about 4 characters per token, the providers' own rule
 * of thumb for English. Close enough to size pieces; the bill uses the
 * provider's count where it sends one.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** A table as Markdown: a header row, the separator, one line per row. Pipes in cells are escaped. */
export function tableToMarkdown(header: string[], rows: string[][]): string {
  const cell = (value: string) => value.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
  const line = (cells: string[]) => `| ${cells.map(cell).join(" | ")} |`;
  if (header.length === 0) return rows.map(line).join("\n");
  return [line(header), line(header.map(() => "---")), ...rows.map(line)].join("\n");
}

/**
 * Sentences of a text, in order. A sentence ends at ".", "!" or "?" followed
 * by a space and a capital, digit or bracket; a line break (a list item, a
 * table row) always ends one.
 */
export function sentencesOf(text: string): string[] {
  return text
    .split(/\n+/)
    .flatMap((line) => line.split(/(?<=[.!?])\s+(?=[A-Z0-9("“])/))
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** One unit of content under a heading path: a block's text (tables already as Markdown). */
interface Unit {
  text: string;
  table?: { header: string[]; rows: string[][] };
}

interface Section {
  path: string[];
  units: Unit[];
}

/** The context line: the title, then the heading path (a first heading equal to the title isn't repeated). */
function contextLine(title: string, path: string[]): string {
  const rest = path[0] === title ? path.slice(1) : path;
  return [title, ...rest].join(" > ");
}

function sectionsOf(source: ChunkSource): Section[] {
  const toUnit = (block: SourceBlock): Unit =>
    block.type === "table" && block.header !== null && block.rows !== null
      ? { text: tableToMarkdown(block.header, block.rows), table: { header: block.header, rows: block.rows } }
      : { text: block.text };

  // A course: all its blocks are one section (rule 1).
  if (source.courseCode !== null) return [{ path: [], units: source.blocks.map(toUnit) }];

  // A page: a new section at every heading; the path keeps the headings above it, by level.
  const sections: Section[] = [];
  const stack: { level: number; text: string }[] = [];
  let current: Section = { path: [], units: [] };
  for (const block of source.blocks) {
    if (block.type === "heading") {
      if (current.units.length > 0) sections.push(current);
      const level = block.level ?? 1;
      while (stack.length > 0 && stack[stack.length - 1]!.level >= level) stack.pop();
      stack.push({ level, text: block.text });
      current = { path: stack.map((h) => h.text), units: [] };
    } else current.units.push(toUnit(block));
  }
  if (current.units.length > 0) sections.push(current);
  return sections;
}

/**
 * Pieces of at most `budget` tokens from sentences, each piece after the
 * first starting with the last one or two sentences of the one before
 * (two when the last one is short). A sentence longer than the budget on its
 * own is cut by words (never by characters), the only way it fits.
 */
export function sentenceWindows(text: string, budget: number): string[] {
  const sentences = sentencesOf(text).flatMap((s) => (estimateTokens(s) <= budget ? [s] : splitByWords(s, budget)));
  const pieces: string[][] = [];
  let piece: string[] = [];
  let size = 0;
  for (const sentence of sentences) {
    const cost = estimateTokens(sentence) + 1;
    if (piece.length > 0 && size + cost > budget) {
      pieces.push(piece);
      const overlap = overlapOf(piece, budget - cost);
      piece = [...overlap];
      size = overlap.reduce((n, s) => n + estimateTokens(s) + 1, 0);
    }
    piece.push(sentence);
    size += cost;
  }
  if (piece.length > 0) pieces.push(piece);
  return pieces.map((p) => p.join(" "));
}

/** The last one or two sentences of a piece, as long as they leave room for the next sentence. */
function overlapOf(piece: string[], room: number): string[] {
  const last = piece[piece.length - 1]!;
  if (piece.length < 2 || estimateTokens(last) > 25) return estimateTokens(last) <= room && piece.length > 1 ? [last] : [];
  const two = piece.slice(-2);
  if (two.reduce((n, s) => n + estimateTokens(s) + 1, 0) <= room) return two;
  return estimateTokens(last) <= room ? [last] : [];
}

function splitByWords(sentence: string, budget: number): string[] {
  // A single "word" over the budget (a long URL, a run of symbols) is the one
  // thing cut by length: there is no boundary inside it to respect.
  const words = sentence.split(/\s+/).flatMap((w) => (estimateTokens(w) <= budget ? [w] : (w.match(new RegExp(`.{1,${budget * 4}}`, "g")) ?? [w])));
  const out: string[] = [];
  let piece: string[] = [];
  for (const word of words) {
    if (piece.length > 0 && estimateTokens([...piece, word].join(" ")) > budget) {
      out.push(piece.join(" "));
      piece = [];
    }
    piece.push(word);
  }
  if (piece.length > 0) out.push(piece.join(" "));
  return out;
}

/** A table too big for one chunk: pieces of rows under the budget, each with a caption and the header row again. */
function tablePieces(table: { header: string[]; rows: string[][] }, budget: number, where: string): string[] {
  const pieces: string[][][] = [];
  let rows: string[][] = [];
  const headerCost = estimateTokens(tableToMarkdown(table.header, [])) + 30;
  for (const row of table.rows) {
    const next = [...rows, row];
    if (rows.length > 0 && headerCost + estimateTokens(tableToMarkdown([], next)) > budget) {
      pieces.push(rows);
      rows = [row];
    } else rows = next;
  }
  if (rows.length > 0) pieces.push(rows);
  let first = 1;
  return pieces.map((part, i) => {
    const caption = `Table under "${where}", rows ${first} to ${first + part.length - 1} of ${table.rows.length} (part ${i + 1} of ${pieces.length}).`;
    first += part.length;
    return `${caption}\n${tableToMarkdown(table.header, part)}`;
  });
}

/** Chunks of one document version under one setting (ADR-022). */
export function chunkDocument(source: ChunkSource, setting: ChunkSetting): Chunk[] {
  const rules = CHUNK_SETTINGS[setting];
  const out: { path: string[]; body: string }[] = [];

  // A course's context line carries its code too, so every piece of a long course names it.
  const title = source.courseCode !== null && !source.title.includes(source.courseCode) ? `${source.courseCode} ${source.title}` : source.title;
  for (const section of sectionsOf(source)) {
    const head = contextLine(title, section.path);
    const budget = Math.max(40, rules.targetTokens - estimateTokens(head) - 2);
    let group: string[] = [];
    let groupSize = 0;
    const flush = () => {
      if (group.length > 0) out.push({ path: section.path, body: group.join("\n\n") });
      group = [];
      groupSize = 0;
    };
    // Rule 1: a course is one chunk when it fits; a longer one is one run of sentence windows (rule 3).
    if (source.courseCode !== null && !section.units.some((u) => u.table)) {
      const whole = section.units.map((u) => u.text).join("\n");
      const pieces = estimateTokens(whole) <= budget ? [whole] : sentenceWindows(whole, budget);
      for (const piece of pieces) out.push({ path: section.path, body: piece });
      continue;
    }
    for (const unit of section.units) {
      const size = estimateTokens(unit.text);
      if (unit.table) {
        // Rule 4: a table stays whole up to the ceiling, alone in its chunk.
        flush();
        if (size + estimateTokens(head) + 2 <= rules.maxTokens) out.push({ path: section.path, body: unit.text });
        else for (const piece of tablePieces(unit.table, budget, head)) out.push({ path: section.path, body: piece });
        continue;
      }
      if (groupSize + size + 2 <= budget) {
        group.push(unit.text);
        groupSize += size + 2;
        continue;
      }
      flush();
      if (size <= budget) {
        group.push(unit.text);
        groupSize = size + 2;
      } else {
        // Rule 3: too big on its own: sentence windows with overlap.
        for (const piece of sentenceWindows(unit.text, budget)) out.push({ path: section.path, body: piece });
      }
    }
    flush();
  }

  return out.map((piece, position) => {
    const text = `${contextLine(title, piece.path)}\n\n${piece.body}`;
    return { position, headingPath: piece.path, text, tokenCount: estimateTokens(text), contentHash: hashText(text) };
  });
}
