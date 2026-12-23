// SSE streaming responses with heartbeats, model masking, and usage tracking.
import { HEARTBEAT_MS, STREAM_HEARTBEAT_HEADER } from "./config.ts";
import { elapsedMs, logger, truncateText } from "./logger.ts";
import type { LogLevel } from "./logger.ts";
import { safeHeaders } from "./errors.ts";
import type { RequestLog, Session, Usage } from "./types.ts";
import { trackUsage, usageFromJson } from "./usage.ts";
import { exposedModelId, maskModelIds } from "./models.ts";
import { ResponseToChatStreamConverter } from "../chat-responses.ts";

function createSseModelMasker() {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";

  const maskLine = (line: string) => {
    const cr = line.endsWith("\r") ? "\r" : "";
    const content = cr ? line.slice(0, -1) : line;
    if (!content.startsWith("data:")) return line;
    const payload = content.slice(5).trim();
    if (!payload || payload === "[DONE]") return line;
    try {
      const value = JSON.parse(payload);
      if (!maskModelIds(value)) return line;
      const space = content[5] === " " ? " " : "";
      return `data:${space}${JSON.stringify(value)}${cr}`;
    } catch {
      return line;
    }
  };

  return {
    push(chunk: Uint8Array) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      return encoder.encode(
        lines.map((line) => `${maskLine(line)}\n`).join(""),
      );
    },
    finish() {
      buffer += decoder.decode();
      const out = buffer ? maskLine(buffer) : "";
      buffer = "";
      return encoder.encode(out);
    },
  };
}

function createUsageObserver() {
  let buffer = "";
  let usage: Usage | undefined;
  const decoder = new TextDecoder();

  const observeLine = (raw: string) => {
    const line = raw.trim();
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    try {
      const found = usageFromJson(JSON.parse(data));
      if (found) usage = found;
    } catch {
      // Non-JSON data line: forward untouched, nothing to count.
    }
  };

  const observeText = (text: string) => {
    buffer += text;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) observeLine(line);
  };

  return {
    push(chunk: Uint8Array) {
      observeText(decoder.decode(chunk, { stream: true }));
    },
    finish() {
      observeText(decoder.decode());
      if (buffer) observeLine(buffer);
      buffer = "";
      return usage;
    },
  };
}

export function streamResponse(
  upstream: Response,
  session: Session,
  ctx?: RequestLog,
) {
  const headers = safeHeaders(upstream.headers);
  for (const [name, value] of Object.entries(STREAM_HEARTBEAT_HEADER)) {
    headers.set(name, value);
  }
  if (!headers.has("cache-control")) headers.set("cache-control", "no-cache");

  const encoder = new TextEncoder();
  const observer = createUsageObserver();
  const masker = createSseModelMasker();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let canceled = false;
  let finalized = false;
  let bytes = 0;
  let chunks = 0;
  let heartbeats = 0;
  let outcome = "completed";
  let failure: string | undefined;

  const finalize = () => {
    if (finalized) return;
    finalized = true;
    if (timer) clearInterval(timer);
    const usageFields = trackUsage(session, observer.finish());
    const level: LogLevel =
      outcome === "upstream_error" || outcome === "empty_body"
        ? "warn"
        : "info";
    logger[level]("stream_finished", {
      requestId: ctx?.requestId,
      apiKey: ctx?.apiKey,
      endpoint: ctx?.endpoint,
      ...(ctx?.model ? { model: ctx.model } : {}),
      sessionId: session.id,
      outcome,
      status: upstream.status,
      durationMs: ctx ? elapsedMs(ctx.startedAt) : undefined,
      bytes,
      chunks,
      heartbeats,
      ...(failure ? { reason: truncateText(failure, 300) } : {}),
      ...usageFields,
    });
  };

  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      let lastWrite = Date.now();
      let atBoundary = true;
      let tail: number[] = [];
      const write = (data: Uint8Array) => {
        if (closed || canceled) return false;
        try {
          controller.enqueue(data);
          bytes += data.byteLength;
          return true;
        } catch {
          closed = true;
          outcome = "client_closed";
          return false;
        }
      };

      if (!write(encoder.encode(": open\n\n"))) {
        finalize();
        return;
      }
      timer = setInterval(() => {
        if (closed || canceled || !atBoundary) return;
        if (Date.now() - lastWrite >= HEARTBEAT_MS) {
          lastWrite = Date.now();
          if (write(encoder.encode(": ping\n\n"))) heartbeats++;
        }
      }, HEARTBEAT_MS / 2);
      (timer as { unref?: () => void }).unref?.();

      try {
        reader = upstream.body?.getReader();
        if (!reader) {
          outcome = "empty_body";
          return;
        }
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) {
            lastWrite = Date.now();
            tail = [...tail, ...value.slice(-4)].slice(-4);
            const n = tail.length;
            atBoundary =
              n >= 2 &&
              tail[n - 1] === 0x0a &&
              (tail[n - 2] === 0x0a ||
                (n >= 4 &&
                  tail[n - 2] === 0x0d &&
                  tail[n - 3] === 0x0a &&
                  tail[n - 4] === 0x0d));
            chunks++;
            const masked = masker.push(value);
            if (masked.byteLength && !write(masked)) break;
            observer.push(value);
          }
        }
        const flushed = masker.finish();
        if (!canceled && outcome !== "client_closed" && flushed.byteLength) {
          write(flushed);
        }
      } catch (err) {
        failure = errorText(err);
        if (canceled) outcome = "canceled";
        else if (outcome !== "client_closed") outcome = "upstream_error";
      } finally {
        if (canceled) outcome = "canceled";
        finalize();
        closed = true;
        try {
          controller.close();
        } catch {}
      }
    },
    cancel(reason) {
      canceled = true;
      outcome = "canceled";
      finalize();
      reader?.cancel(reason).catch(() => {});
    },
  });

  return new Response(body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

export function streamChatFromResponses(
  upstream: Response,
  modelId: string,
  session: Session,
  ctx?: RequestLog,
) {
  const headers = safeHeaders(upstream.headers);
  headers.set("content-type", "text/event-stream");
  for (const [name, value] of Object.entries(STREAM_HEARTBEAT_HEADER)) {
    headers.set(name, value);
  }
  if (!headers.has("cache-control")) headers.set("cache-control", "no-cache");

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const converter = new ResponseToChatStreamConverter(exposedModelId(modelId));
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let canceled = false;
  let finalized = false;
  let bytes = 0;
  let chunks = 0;
  let heartbeats = 0;
  let outcome = "completed";
  let failure: string | undefined;
  let usage: Usage | undefined;
  let buffer = "";

  const finalize = () => {
    if (finalized) return;
    finalized = true;
    if (timer) clearInterval(timer);
    const usageFields = trackUsage(session, usage);
    const level: LogLevel =
      outcome === "upstream_error" || outcome === "empty_body"
        ? "warn"
        : "info";
    logger[level]("stream_finished", {
      requestId: ctx?.requestId,
      apiKey: ctx?.apiKey,
      endpoint: ctx?.endpoint,
      ...(ctx?.model ? { model: ctx.model } : {}),
      sessionId: session.id,
      outcome,
      status: upstream.status,
      durationMs: ctx ? elapsedMs(ctx.startedAt) : undefined,
      bytes,
      chunks,
      heartbeats,
      ...(failure ? { reason: truncateText(failure, 300) } : {}),
      ...usageFields,
    });
  };

  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      let lastWrite = Date.now();
      const write = (data: Uint8Array) => {
        if (closed || canceled) return false;
        try {
          controller.enqueue(data);
          bytes += data.byteLength;
          return true;
        } catch {
          closed = true;
          outcome = "client_closed";
          return false;
        }
      };
      const emitChunk = (chunk: any) => {
        if (chunk.usage) usage = usageFromJson(chunk) ?? usage;
        chunks++;
        return write(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      };
      const processLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) return true;
        const data = trimmed.slice(5).trim();
        if (!data || data === "[DONE]") return true;
        let event: any;
        try {
          event = JSON.parse(data);
        } catch {
          return true;
        }
        for (const chunk of converter.convertEvent(event)) {
          if (!emitChunk(chunk)) return false;
        }
        return true;
      };

      if (!write(encoder.encode(": open\n\n"))) {
        finalize();
        return;
      }
      timer = setInterval(() => {
        if (closed || canceled) return;
        if (Date.now() - lastWrite >= HEARTBEAT_MS) {
          lastWrite = Date.now();
          if (write(encoder.encode(": ping\n\n"))) heartbeats++;
        }
      }, HEARTBEAT_MS / 2);
      (timer as { unref?: () => void }).unref?.();

      try {
        reader = upstream.body?.getReader();
        if (!reader) {
          outcome = "empty_body";
          return;
        }
        let stopped = false;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value) continue;
          lastWrite = Date.now();
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!processLine(line)) {
              stopped = true;
              break;
            }
          }
          if (stopped) break;
        }
        if (!stopped) {
          buffer += decoder.decode();
          if (buffer) processLine(buffer);
          for (const chunk of converter.finish()) {
            if (!emitChunk(chunk)) break;
          }
          if (!canceled && outcome !== "client_closed") {
            write(encoder.encode("data: [DONE]\n\n"));
          }
        }
      } catch (err) {
        failure = errorText(err);
        if (canceled) outcome = "canceled";
        else if (outcome !== "client_closed") outcome = "upstream_error";
      } finally {
        if (canceled) outcome = "canceled";
        finalize();
        closed = true;
        try {
          controller.close();
        } catch {}
      }
    },
    cancel(reason) {
      canceled = true;
      outcome = "canceled";
      finalize();
      reader?.cancel(reason).catch(() => {});
    },
  });

  return new Response(body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}
