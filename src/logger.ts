// Structured JSON logging helpers.
import type { RequestLog } from "./types.ts";

export type LogLevel = "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;

function emitLog(level: LogLevel, event: string, fields: LogFields = {}) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event,
    ...fields,
  });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

export const logger: Record<
  LogLevel,
  (event: string, fields?: LogFields) => void
> = {
  info: (event, fields) => emitLog("info", event, fields),
  warn: (event, fields) => emitLog("warn", event, fields),
  error: (event, fields) => emitLog("error", event, fields),
};

export function truncateText(value: string, max = 300) {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export function errorText(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}

export function elapsedMs(startedAt: number) {
  return Math.round(performance.now() - startedAt);
}

export function logLevelForStatus(status: number): LogLevel {
  return status >= 500 ? "error" : status >= 400 ? "warn" : "info";
}

export function logRequestCompleted(ctx: RequestLog, status: number) {
  const fields: LogFields = {
    requestId: ctx.requestId,
    method: ctx.method,
    path: ctx.path,
    status,
    durationMs: elapsedMs(ctx.startedAt),
  };
  if (ctx.apiKey) fields.apiKey = ctx.apiKey;
  if (ctx.model) fields.model = ctx.model;
  if (ctx.stream !== undefined) fields.stream = ctx.stream;
  if (ctx.endpoint) fields.endpoint = ctx.endpoint;
  if (ctx.attempts) fields.attempts = ctx.attempts;
  if (ctx.sessionId) fields.sessionId = ctx.sessionId;
  if (ctx.reason) fields.reason = ctx.reason;
  if (ctx.usage) Object.assign(fields, ctx.usage);
  logger[logLevelForStatus(status)]("request_completed", fields);
}

export function previewText(value: string, max = 300) {
  return truncateText(value.replace(/\s+/g, " ").trim(), max);
}

export function previewBytes(bytes: Uint8Array, max = 300) {
  return previewText(new TextDecoder().decode(bytes), max);
}
