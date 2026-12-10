/**
 * A tiny logger: one readable line per event.
 *
 *   2026-11-29T09:00:00.000Z INFO  [frontier] added url=https://... depth=1
 *
 * Every module creates its own logger with a scope name, so each line says
 * where it came from. Levels let a run be quiet (info) or show every
 * decision (debug), set with LOG_LEVEL.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

let threshold: LogLevel = "info";

export function setLogLevel(level: LogLevel): void {
  threshold = level;
}

/** Where lines go: the console by default; a command can send them elsewhere (a file), so its own output stays readable. */
let sink: ((line: string, level: LogLevel) => void) | null = null;

export function setLogSink(next: ((line: string, level: LogLevel) => void) | null): void {
  sink = next;
}

export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

function renderValue(value: unknown): string {
  if (value instanceof Error) return JSON.stringify(value.message);
  if (typeof value === "string") return value.includes(" ") ? JSON.stringify(value) : value;
  return JSON.stringify(value);
}

function renderFields(fields: LogFields): string {
  return Object.entries(fields)
    .map(([key, value]) => `${key}=${renderValue(value)}`)
    .join(" ");
}

export function createLogger(scope: string): Logger {
  const write = (level: LogLevel, message: string, fields?: LogFields): void => {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[threshold]) return;
    const suffix = fields && Object.keys(fields).length > 0 ? ` ${renderFields(fields)}` : "";
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${message}${suffix}`;
    if (sink) sink(line, level);
    else if (level === "warn" || level === "error") console.error(line);
    else console.log(line);
  };
  return {
    debug: (message, fields) => write("debug", message, fields),
    info: (message, fields) => write("info", message, fields),
    warn: (message, fields) => write("warn", message, fields),
    error: (message, fields) => write("error", message, fields),
  };
}
