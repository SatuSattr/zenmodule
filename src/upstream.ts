// Upstream client, CLI version headers, warm-up, and retry handling.
import OpenAI from "openai";
import {
  BASE,
  FALLBACK_VERSION,
  FREE_LIMIT_RETRIES,
  SEMVER,
  VERSION_CACHE,
  VERSION_RETRY,
  VERSION_TIMEOUT,
  VERSION_URL,
  WARMUP_TIMEOUT,
} from "./config.ts";
import {
  elapsedMs,
  errorText,
  logger,
  previewBytes,
  truncateText,
} from "./logger.ts";
import { apiError, rawResponse } from "./errors.ts";
import { maskKey } from "./auth.ts";
import { readySession, rotateSession } from "./sessions.ts";
import { readTool, responsesReadTool, systemPrompt } from "./shaping.ts";
import type { RequestLog, Session } from "./types.ts";

const openai = new OpenAI({
  apiKey: "public",
  baseURL: BASE,
  maxRetries: 0,
  timeout: 10 * 60_000,
});

export function parseVersion(raw: unknown) {
  const value = String(raw ?? "").replace(/^v/, "");
  return SEMVER.test(value) ? value : undefined;
}

let versionCache: { value: string; until: number } | undefined;
export async function agentVersion() {
  if (versionCache && Date.now() < versionCache.until)
    return versionCache.value;
  let value = FALLBACK_VERSION;
  let ok = false;
  let failure: string | undefined;
  // AbortSignal alone cannot interrupt a stuck getaddrinfo, so race a hard timer.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("version timeout")),
      VERSION_TIMEOUT,
    );
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    const res = await Promise.race([
      fetch(VERSION_URL, { signal: AbortSignal.timeout(VERSION_TIMEOUT) }),
      timeout,
    ]);
    const fetched = parseVersion((await res.json()).version);
    if (fetched) {
      value = fetched;
      ok = true;
    } else {
      failure = "invalid_version";
    }
  } catch (err) {
    // Offline or slow CDN: keep the fallback and retry after a cooldown.
    failure = errorText(err);
  } finally {
    if (timer) clearTimeout(timer);
  }
  versionCache = {
    value,
    until: Date.now() + (ok ? VERSION_CACHE : VERSION_RETRY),
  };
  if (!ok) {
    logger.warn("version_fetch_failed", {
      versionUrl: VERSION_URL,
      reason: truncateText(failure ?? "unknown", 200),
      fallbackVersion: value,
      retryAfterMs: VERSION_RETRY,
    });
  }
  return value;
}

export async function requestHeaders(sessionId?: string) {
  const headers: Record<string, string> = {
    "user-agent": `opencode/latest/${await agentVersion()}/cli`,
    "x-opencode-client": "cli",
    accept: "*/*",
  };
  if (sessionId) headers["x-opencode-session"] = sessionId;
  return headers;
}

export async function upstreamFetch(
  method: "GET" | "POST",
  path: string,
  options: {
    headers: Record<string, string>;
    body?: unknown;
    signal?: AbortSignal;
  },
) {
  const requestOptions: any = {
    method,
    path,
    headers: options.headers,
  };
  if (options.body !== undefined) requestOptions.body = options.body;
  if (options.signal) requestOptions.signal = options.signal;
  const { req, url } = await openai.buildRequest(requestOptions);
  return fetch(url, options.signal ? { ...req, signal: options.signal } : req);
}

function isFreeUsageLimit(bytes: Uint8Array) {
  const text = new TextDecoder().decode(bytes);
  try {
    const json = JSON.parse(text);
    return (
      json?.error?.type === "FreeUsageLimitError" ||
      json?.type === "FreeUsageLimitError" ||
      json?.error?.code === "FreeUsageLimitError" ||
      text.includes("FreeUsageLimitError")
    );
  } catch {
    return text.includes("FreeUsageLimitError");
  }
}

function warmupBody(path: string, model: string) {
  if (path === "/responses") {
    return {
      model,
      instructions: systemPrompt(),
      input: [
        {
          role: "user",
          content: [{ type: "input_text", text: "hi" }],
        },
      ],
      tools: [responsesReadTool],
      stream: true,
      max_output_tokens: 16,
      reasoning: { effort: "minimal" },
    };
  }
  return {
    model,
    messages: [
      { role: "system", content: systemPrompt() },
      { role: "user", content: "hi" },
    ],
    tools: [readTool],
    stream: true,
    stream_options: { include_usage: true },
    max_completion_tokens: 8,
  };
}

async function warmupSession(
  session: Session,
  path: string,
  model: string,
  signal?: AbortSignal,
  ctx?: RequestLog,
) {
  const startedAt = performance.now();
  const timeout = AbortSignal.timeout(WARMUP_TIMEOUT);
  const warmupSignal =
    signal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([signal, timeout])
      : (signal ?? timeout);
  try {
    const res = await upstreamFetch("POST", path, {
      headers: await requestHeaders(session.id),
      body: warmupBody(path, model),
      signal: warmupSignal,
    });
    await res.arrayBuffer();
    if (!res.ok) {
      logger.warn("session_warmup", {
        requestId: ctx?.requestId,
        endpoint: path,
        sessionId: session.id,
        upstreamStatus: res.status,
        durationMs: elapsedMs(startedAt),
      });
      return false;
    }
    logger.info("session_warmup", {
      requestId: ctx?.requestId,
      endpoint: path,
      sessionId: session.id,
      durationMs: elapsedMs(startedAt),
    });
    return true;
  } catch (err) {
    logger.warn("session_warmup", {
      requestId: ctx?.requestId,
      endpoint: path,
      sessionId: session.id,
      reason: truncateText(errorText(err), 200),
      durationMs: elapsedMs(startedAt),
    });
    return false;
  }
}

export async function requestUpstream(
  apiKey: string,
  path: string,
  body: unknown,
  signal?: AbortSignal,
  ctx?: RequestLog,
) {
  if (ctx) ctx.endpoint = path;
  let session = readySession(apiKey, ctx);
  const modelId =
    typeof (body as any)?.model === "string" ? (body as any).model : undefined;
  const maxAttempts = FREE_LIMIT_RETRIES + 1;
  for (let attempt = 0; attempt <= FREE_LIMIT_RETRIES; attempt++) {
    if (attempt > 0) session = rotateSession(apiKey, "free_usage_limit", ctx);
    if (ctx) {
      ctx.attempts = attempt + 1;
      ctx.sessionId = session.id;
    }
    if (attempt > 0 && modelId) {
      await warmupSession(session, path, modelId, signal, ctx);
    }
    const attemptStartedAt = performance.now();
    let res: Response;
    try {
      res = await upstreamFetch("POST", path, {
        headers: await requestHeaders(session.id),
        body,
        signal,
      });
    } catch (err) {
      if (signal?.aborted) {
        if (ctx) ctx.reason = "client_closed";
        return { error: new Response(null, { status: 499 }) };
      }
      const message = errorText(err);
      if (ctx) ctx.reason = "upstream_unreachable";
      logger.error("upstream_unreachable", {
        requestId: ctx?.requestId,
        apiKey: ctx?.apiKey ?? maskKey(apiKey),
        endpoint: path,
        ...(ctx?.model ? { model: ctx.model } : {}),
        ...(ctx?.stream !== undefined ? { stream: ctx.stream } : {}),
        attempt: attempt + 1,
        maxAttempts,
        durationMs: elapsedMs(attemptStartedAt),
        reason: truncateText(message, 300),
      });
      return {
        error: apiError(
          502,
          "server_error",
          "upstream_unreachable",
          `Failed to reach upstream: ${message}`,
        ),
      };
    }
    if (res.ok) return { res, session };
    const bytes = new Uint8Array(await res.arrayBuffer());
    const freeLimit = isFreeUsageLimit(bytes);
    if (attempt < FREE_LIMIT_RETRIES && freeLimit) {
      logger.warn("upstream_retry", {
        requestId: ctx?.requestId,
        apiKey: ctx?.apiKey ?? maskKey(apiKey),
        endpoint: path,
        ...(ctx?.model ? { model: ctx.model } : {}),
        ...(ctx?.stream !== undefined ? { stream: ctx.stream } : {}),
        attempt: attempt + 1,
        maxAttempts,
        upstreamStatus: res.status,
        reason: "FreeUsageLimitError",
        sessionId: session.id,
        durationMs: elapsedMs(attemptStartedAt),
      });
      continue;
    }
    if (ctx) ctx.reason = freeLimit ? "free_usage_limit" : "upstream_error";
    logger[res.status >= 500 ? "error" : "warn"]("upstream_error", {
      requestId: ctx?.requestId,
      apiKey: ctx?.apiKey ?? maskKey(apiKey),
      endpoint: path,
      ...(ctx?.model ? { model: ctx.model } : {}),
      ...(ctx?.stream !== undefined ? { stream: ctx.stream } : {}),
      upstreamStatus: res.status,
      upstreamStatusText: res.statusText || undefined,
      attempt: attempt + 1,
      maxAttempts,
      sessionId: session.id,
      ...(freeLimit ? { errorType: "FreeUsageLimitError" } : {}),
      durationMs: elapsedMs(attemptStartedAt),
      bodyPreview: previewBytes(bytes),
    });
    return {
      error: rawResponse(res.status, res.statusText, res.headers, bytes),
    };
  }
  if (ctx) ctx.reason = "upstream_error";
  return {
    error: apiError(
      502,
      "server_error",
      "upstream_error",
      "Upstream request failed.",
    ),
  };
}
