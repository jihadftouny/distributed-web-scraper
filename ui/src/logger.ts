/**
 * The API's tiny logger (src/shared/logger.ts), for the browser console: one
 * readable line per event, with the scope it came from.
 *
 *   2026-12-02T09:00:00.000Z INFO  [api] request method=GET path=/crawls status=200 ms=12
 *
 * debug lines show only when the console's "Verbose" level is on.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";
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

/** "method=GET status=200": the fields as key=value pairs. */
export function renderFields(fields: LogFields): string {
  return Object.entries(fields)
    .map(([key, value]) => `${key}=${renderValue(value)}`)
    .join(" ");
}

export function createLogger(scope: string): Logger {
  const write = (level: LogLevel, message: string, fields?: LogFields): void => {
    const suffix = fields && Object.keys(fields).length > 0 ? ` ${renderFields(fields)}` : "";
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${message}${suffix}`;
    console[level](line);
  };
  return {
    debug: (message, fields) => write("debug", message, fields),
    info: (message, fields) => write("info", message, fields),
    warn: (message, fields) => write("warn", message, fields),
    error: (message, fields) => write("error", message, fields),
  };
}
