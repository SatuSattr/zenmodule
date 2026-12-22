// ZenModule: OpenAI-compatible gateway for OpenCode Zen free models.
//
// Upstream requests go through the official openai client's request builder
// (auth, JSON encoding, headers) while responses are still proxied as raw
// Responses so SSE and upstream error bodies are not rewritten.
import OpenAI from "openai";
import { readFileSync } from "node:fs";
import {
  ResponseToChatStreamConverter,
  chatToResponsesBody,
} from "./chat-responses.ts";

export function envString(
  name: string,
  fallback: string,
  env: Record<string, string | undefined> = process.env,
) {
  const value = env[name]?.trim();
  return value || fallback;
}

export function envUrl(
  name: string,
  fallback: string,
  env: Record<string, string | undefined> = process.env,
) {
  return envString(name, fallback, env).replace(/\/+$/, "");
}

export function envInt(
  name: string,
  fallback: number,
  min = 0,
  env: Record<string, string | undefined> = process.env,
) {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min) return fallback;
  return Math.trunc(value);
}

export function envRegex(
  name: string,
  fallback: RegExp,
  env: Record<string, string | undefined> = process.env,
) {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  try {
    return new RegExp(raw);
  } catch {
    return fallback;
  }
}

export function envBool(
  name: string,
  fallback = false,
  env: Record<string, string | undefined> = process.env,
) {
  const raw = env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === "true" || raw === "1" || raw === "yes" || raw === "on") {
    return true;
  }
  if (raw === "false" || raw === "0" || raw === "no" || raw === "off") {
    return false;
  }
  return fallback;
}

const BASE = envUrl("ZEN_BASE", "https://opencode.ai/inference/openai/v1");
const VERSION_URL = envString(
  "ZEN_VERSION_URL",
  "https://raw.githubusercontent.com/anomalyco/opencode/refs/heads/dev/package.json",
);
// shortcut: the dev branch can lag the latest release and raw GitHub is rate
// limited; the free tier only checks the UA shape, so a plausible version is enough.
const FALLBACK_VERSION = envString("ZEN_FALLBACK_VERSION", "2.3.0");
const VERSION_TIMEOUT = envInt("ZEN_VERSION_TIMEOUT_MS", 3000, 1);
const VERSION_CACHE = envInt("ZEN_VERSION_CACHE_MS", 10 * 60_000);
const VERSION_RETRY = envInt("ZEN_VERSION_RETRY_MS", 30_000);
const SEMVER = envRegex(
  "ZEN_SEMVER_PATTERN",
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
);

const MODELS_TTL = envInt("ZEN_MODELS_TTL_MS", 5 * 60_000);
const MODELS_TIMEOUT = envInt("ZEN_MODELS_TIMEOUT_MS", 10_000, 1);
const SESSION_MAX_AGE = envInt("ZEN_SESSION_MAX_AGE_MS", 35 * 60_000, 1);
const ROTATE_MIN = envInt("ZEN_ROTATE_MIN_TOKENS", 2_000_000, 1);
const ROTATE_MAX = Math.max(
  ROTATE_MIN,
  envInt("ZEN_ROTATE_MAX_TOKENS", 4_000_000, 1),
);
const FREE_LIMIT_RETRIES = envInt("ZEN_FREE_LIMIT_RETRIES", 2);
const WARMUP_TIMEOUT = envInt("ZEN_WARMUP_TIMEOUT_MS", 20_000, 1);
const HEARTBEAT_MS = envInt("ZEN_HEARTBEAT_MS", 10_000, 1);
const DEFAULT_OUTPUT_CAP = envInt("ZEN_DEFAULT_OUTPUT_CAP", 32_000, 1);
const OFFICIAL_BASE = envUrl(
  "ZEN_OFFICIAL_BASE",
  "https://opencode.ai/inference/openai/v1",
);
const IP_URL = envUrl("ZEN_IP_URL", "https://free.freeipapi.com/api/v1/json");
const IP_TIMEOUT = envInt("ZEN_IP_TIMEOUT_MS", 5000, 1);
// shortcut: Vercel Hobby hard-caps a function invocation at 300s; heartbeats
// avoid idle cutoffs, and longer generations need a non-Vercel Bun host.
const STREAM_HEARTBEAT_HEADER = { "x-accel-buffering": "no" };

function parseApiKeys(raw: string) {
  return new Set(
    raw
      .split(",")
      .map((key) => key.trim())
      .filter(Boolean),
  );
}

export const API_KEYS = parseApiKeys(
  process.env.ZENMODULE_API_KEY ?? process.env.ZEN_API_KEY ?? "",
);
export const BYPASS_API_KEY = envBool("ZENMODULE_BYPASS_API_KEY", false);
const BYPASS_SESSION_KEY = "__zenmodule_bypass__";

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

export function maskKey(key: string) {
  if (key === BYPASS_SESSION_KEY) return "bypass";
  if (key.length <= 10) return "***";
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}

function truncateText(value: string, max = 300) {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function errorText(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}

function elapsedMs(startedAt: number) {
  return Math.round(performance.now() - startedAt);
}

export type RequestLog = {
  requestId: string;
  startedAt: number;
  method: string;
  path: string;
  apiKey?: string;
  model?: string;
  stream?: boolean;
  endpoint?: string;
  sessionId?: string;
  attempts?: number;
  reason?: string;
  usage?: UsageFields;
};

function logLevelForStatus(status: number): LogLevel {
  return status >= 500 ? "error" : status >= 400 ? "warn" : "info";
}

function logRequestCompleted(ctx: RequestLog, status: number) {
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

function previewText(value: string, max = 300) {
  return truncateText(value.replace(/\s+/g, " ").trim(), max);
}

function previewBytes(bytes: Uint8Array, max = 300) {
  return previewText(new TextDecoder().decode(bytes), max);
}

const AUTH_MODE = BYPASS_API_KEY
  ? "bypass"
  : API_KEYS.size
    ? "api_key"
    : "unconfigured";
const startFields: LogFields = {
  upstreamBase: BASE,
  authMode: AUTH_MODE,
  apiKeyCount: API_KEYS.size,
  modelsTtlMs: MODELS_TTL,
  sessionMaxAgeMs: SESSION_MAX_AGE,
  heartbeatMs: HEARTBEAT_MS,
  freeLimitRetries: FREE_LIMIT_RETRIES,
};
if (AUTH_MODE === "unconfigured") {
  logger.warn("config_loaded", {
    ...startFields,
    message:
      "ZENMODULE_API_KEY is not set; all requests will be rejected with 401",
  });
} else {
  logger.info("config_loaded", startFields);
}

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

async function requestHeaders(sessionId?: string) {
  const headers: Record<string, string> = {
    "user-agent": `opencode/latest/${await agentVersion()}/cli`,
    "x-opencode-client": "cli",
    accept: "*/*",
  };
  if (sessionId) headers["x-opencode-session"] = sessionId;
  return headers;
}

const ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const issuedSessions = new Set<string>();

function randInt(max: number) {
  return crypto.getRandomValues(new Uint32Array(1))[0] % max;
}

// Same encoding as ZenFree.js sessionID(): 12 hex of the descending timestamp.
export function sessionTime(ms: number) {
  return BigInt.asUintN(48, ~((BigInt(ms) << 12n) + 1n))
    .toString(16)
    .padStart(12, "0");
}

function randomSuffix() {
  return Array.from(
    crypto.getRandomValues(new Uint8Array(14)),
    (b) => ALPHABET[b % 62],
  ).join("");
}

export function newSession(ms = Date.now()) {
  let id: string;
  do {
    id = "ses_" + sessionTime(ms) + randomSuffix();
  } while (issuedSessions.has(id));
  issuedSessions.add(id);
  return id;
}

export type Session = {
  id: string;
  createdAt: number;
  tokens: number;
  rotateAt: number;
};

export const sessions = new Map<string, Session>();

function rotateThreshold() {
  return ROTATE_MIN + randInt(ROTATE_MAX - ROTATE_MIN + 1);
}

function createSession(
  key: string,
  reason: string,
  previous?: Session,
  ctx?: RequestLog,
) {
  // Timestamp is taken inside this function: a real creation time, never backdated.
  const createdAt = Date.now();
  const session: Session = {
    id: newSession(createdAt),
    createdAt,
    tokens: 0,
    rotateAt: rotateThreshold(),
  };
  sessions.set(key, session);
  if (ctx) ctx.sessionId = session.id;
  if (previous) {
    logger.info("session_rotated", {
      requestId: ctx?.requestId,
      apiKey: maskKey(key),
      reason,
      previousSessionId: previous.id,
      sessionId: session.id,
      ageMs: createdAt - previous.createdAt,
      previousTokens: previous.tokens,
      rotateAtTokens: session.rotateAt,
    });
  } else {
    logger.info("session_created", {
      requestId: ctx?.requestId,
      apiKey: maskKey(key),
      reason,
      sessionId: session.id,
      rotateAtTokens: session.rotateAt,
    });
  }
  return session;
}

export function readySession(key: string, ctx?: RequestLog) {
  const now = Date.now();
  const current = sessions.get(key);
  if (current && now - current.createdAt > SESSION_MAX_AGE) {
    return createSession(key, "max_age", current, ctx);
  }
  if (current && current.tokens >= current.rotateAt) {
    return createSession(key, "token_limit", current, ctx);
  }
  if (current) {
    if (ctx) ctx.sessionId = current.id;
    return current;
  }
  return createSession(key, "initial", undefined, ctx);
}

export function rotateSession(
  key: string,
  reason = "free_usage_limit",
  ctx?: RequestLog,
) {
  const previous = sessions.get(key);
  return createSession(key, reason, previous, ctx);
}

type Usage = { input: number; output: number; total: number };

type UsageFields = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  usageMissing?: boolean;
  sessionId: string;
  sessionTokens: number;
  rotateAtTokens: number;
};

function trackUsage(session: Session, usage?: Usage): UsageFields {
  if (usage) session.tokens += usage.total;
  return usage
    ? {
        inputTokens: usage.input,
        outputTokens: usage.output,
        totalTokens: usage.total,
        sessionId: session.id,
        sessionTokens: session.tokens,
        rotateAtTokens: session.rotateAt,
      }
    : {
        usageMissing: true,
        sessionId: session.id,
        sessionTokens: session.tokens,
        rotateAtTokens: session.rotateAt,
      };
}

export function usageFromJson(value: any): Usage | undefined {
  const usage = value?.usage ?? value?.response?.usage;
  if (!usage || typeof usage !== "object") return undefined;
  const input = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
  const output =
    Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
  if (!input && !output) return undefined;
  return { input, output, total: input + output };
}

export type ModelRecord = Record<string, any>;

export function exposedModelId(id: string) {
  return id.replace(/-free$/, "");
}

export function usesResponsesApi(model: ModelRecord) {
  const api = model?.api;
  return !!(
    api &&
    typeof api === "object" &&
    api.responses &&
    !api["chat-completions"]
  );
}

const CHAT_SDK = {
  aisdk: "@ai-sdk/openai-compatible",
  opencodeai: "@opencode/ai/providers/openai-compatible",
};

// Responses-only models are shown as chat-completions models in the catalog;
// the request translator is separate and still uses the raw upstream record.
export function exposeModel(model: ModelRecord) {
  const exposed: ModelRecord = { ...model, id: exposedModelId(model.id) };
  if (typeof exposed.name === "string") {
    exposed.name = exposed.name.replace(/\s*\bfree\b\s*/gi, " ").trim();
  }
  if (typeof exposed.family === "string") {
    exposed.family = exposed.family
      .replace(/(^|[-_\s])free(?=$|[-_\s])/gi, "")
      .replace(/^[-_\s]+|[-_\s]+$/g, "");
  }
  const apis = model.api;
  if (
    apis &&
    typeof apis === "object" &&
    !apis["chat-completions"] &&
    apis.responses
  ) {
    const { responses, ...rest } = apis;
    const chatApi = {
      ...responses,
      ...(responses.sdk && typeof responses.sdk === "object"
        ? { sdk: { ...responses.sdk, ...CHAT_SDK } }
        : {}),
    };
    exposed.api = { ...rest, "chat-completions": chatApi };
    if (!exposed.recommended_api || exposed.recommended_api === "responses") {
      exposed.recommended_api = "chat-completions";
    }
  }
  return exposed;
}

function maskModelIds(value: unknown) {
  let changed = false;
  if (Array.isArray(value)) {
    for (const item of value) if (maskModelIds(item)) changed = true;
  } else if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const [key, item] of Object.entries(record)) {
      if (key === "model" && typeof item === "string") {
        const masked = exposedModelId(item);
        if (masked !== item) {
          record[key] = masked;
          changed = true;
        }
      } else if (maskModelIds(item)) {
        changed = true;
      }
    }
  }
  return changed;
}

function isOpenAIBase(value: unknown, base: string) {
  if (typeof value !== "string") return false;
  const url = value.replace(/\/+$/, "");
  return url === base || url === OFFICIAL_BASE;
}

export function isFreeOpenAIModel(model: ModelRecord, base = BASE) {
  const inputPrice = model?.cost?.text?.input?.price;
  const outputPrice = model?.cost?.text?.output?.price;
  if (inputPrice !== 0) return false;
  if (outputPrice !== undefined && outputPrice !== 0) return false;
  return Object.entries(model?.api ?? {}).some(
    ([key, api]) =>
      (key === "chat-completions" || key === "responses") &&
      api !== null &&
      typeof api === "object" &&
      isOpenAIBase((api as any).base_url, base),
  );
}

type Catalog = {
  expires: number;
  payload: { object: string; data: ModelRecord[]; [key: string]: unknown };
  byId: Map<string, ModelRecord>;
};

let catalog: Catalog | undefined;
let catalogLoading: Promise<Catalog> | undefined;

class UpstreamError extends Error {
  constructor(
    readonly status: number,
    readonly statusText: string,
    readonly headers: Headers,
    readonly bodyBytes: Uint8Array,
  ) {
    super(`upstream ${status}`);
  }

  toResponse() {
    return rawResponse(
      this.status,
      this.statusText,
      this.headers,
      this.bodyBytes,
    );
  }
}

// Build the request with the official OpenAI SDK (auth, JSON serialization,
// headers), then fetch it raw so error bodies and SSE bytes stay untouched.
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

async function loadModels(ctx?: RequestLog): Promise<Catalog> {
  const startedAt = performance.now();
  try {
    const res = await upstreamFetch("GET", "/models", {
      headers: await requestHeaders(),
      signal: AbortSignal.timeout(MODELS_TIMEOUT),
    });
    if (!res.ok) {
      const bodyBytes = new Uint8Array(await res.arrayBuffer());
      const err = new UpstreamError(
        res.status,
        res.statusText,
        res.headers,
        bodyBytes,
      );
      logger[res.status >= 500 ? "error" : "warn"]("catalog_fetch_failed", {
        requestId: ctx?.requestId,
        upstreamStatus: res.status,
        upstreamStatusText: res.statusText || undefined,
        durationMs: elapsedMs(startedAt),
        bodyPreview: previewBytes(bodyBytes),
      });
      throw err;
    }
    const json = await res.json();
    const upstreamModels = Array.isArray(json?.data) ? json.data.length : 0;
    const freeModels: ModelRecord[] = Array.isArray(json?.data)
      ? json.data.filter((model: ModelRecord) => isFreeOpenAIModel(model))
      : [];
    const data: ModelRecord[] = freeModels.map((model) => exposeModel(model));
    const payload = {
      ...(json && typeof json === "object" && !Array.isArray(json) ? json : {}),
      object: typeof json?.object === "string" ? json.object : "list",
      data,
    };
    catalog = {
      expires: Date.now() + MODELS_TTL,
      payload,
      byId: new Map(
        freeModels.map((model) => [exposedModelId(model.id), model]),
      ),
    };
    logger.info("catalog_loaded", {
      requestId: ctx?.requestId,
      upstreamModels,
      freeModels: data.length,
      durationMs: elapsedMs(startedAt),
      cacheTtlMs: MODELS_TTL,
    });
    return catalog;
  } catch (err) {
    if (!(err instanceof UpstreamError)) {
      logger.error("catalog_fetch_failed", {
        requestId: ctx?.requestId,
        durationMs: elapsedMs(startedAt),
        reason: truncateText(errorText(err), 300),
      });
    }
    throw err;
  }
}

export async function getCatalog(ctx?: RequestLog) {
  if (catalog && Date.now() < catalog.expires) return catalog;
  if (!catalogLoading) {
    catalogLoading = loadModels(ctx).finally(() => {
      catalogLoading = undefined;
    });
  }
  return catalogLoading;
}

export function resetCatalogForTests() {
  catalog = undefined;
  catalogLoading = undefined;
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "content-encoding",
]);

function safeHeaders(source: Headers) {
  const out = new Headers();
  for (const [name, value] of source) {
    if (!HOP_BY_HOP.has(name.toLowerCase())) out.set(name, value);
  }
  return out;
}

function rawResponse(
  status: number,
  statusText: string,
  headers: Headers,
  bytes: Uint8Array,
) {
  return new Response(bytes, {
    status,
    statusText,
    headers: safeHeaders(headers),
  });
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

const readTool = {
  type: "function",
  function: {
    name: "read",
    description: "Read the contents of a file.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
};

const responsesReadTool = {
  type: "function",
  name: "read",
  description: "Read the contents of a file.",
  parameters: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
};

function systemPrompt(cwd = "none") {
  return ["<env>", `  Working directory: ${cwd}`, "</env>"].join("\n");
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (typeof part?.text === "string") return part.text;
        return "";
      })
      .join("\n");
  }
  return "";
}

const hasEnv = (text: string) =>
  text.includes("<env>") && text.includes("Working directory:");

export function withEnv(messages: any[]) {
  const systemish = messages.filter(
    (message) => message?.role === "system" || message?.role === "developer",
  );
  if (systemish.some((message) => hasEnv(contentText(message.content)))) {
    return messages;
  }
  const cwd = systemish.some((message) =>
    contentText(message.content).includes("<cwd>"),
  )
    ? "follow <cwd>"
    : "none";
  return [{ role: "system", content: systemPrompt(cwd) }, ...messages];
}

export function withEnvInstructions(instructions: unknown) {
  const text = typeof instructions === "string" ? instructions : "";
  if (hasEnv(text)) return instructions;
  const cwd = text.includes("<cwd>") ? "follow <cwd>" : "none";
  const env = systemPrompt(cwd);
  return text ? `${env}\n\n${text}` : env;
}

export function withReadTool(tools: unknown) {
  const list = Array.isArray(tools) ? tools : [];
  const hasRead = list.some(
    (tool: any) =>
      tool?.function?.name === "read" ||
      (tool?.type === "function" && tool?.name === "read"),
  );
  return hasRead ? list : [...list, readTool];
}

export function withResponsesReadTool(tools: unknown) {
  const list = Array.isArray(tools) ? tools : [];
  const hasRead = list.some(
    (tool: any) => tool?.name === "read" || tool?.function?.name === "read",
  );
  return hasRead ? list : [...list, responsesReadTool];
}

const outputCap = (model: ModelRecord) =>
  Number(model.limit?.output) || DEFAULT_OUTPUT_CAP;

export function maxTokens(body: any, model: ModelRecord) {
  const cap = outputCap(model);
  const asked = Number(body.max_completion_tokens ?? body.max_tokens);
  return Number.isFinite(asked) && asked > 0 ? Math.min(asked, cap) : cap;
}

export function buildChatBody(body: any, model: ModelRecord) {
  const out = { ...body, model: model.id };
  out.messages = withEnv(Array.isArray(body.messages) ? body.messages : []);
  out.tools = withReadTool(body.tools);
  out.stream = true;
  out.stream_options = {
    ...(body.stream_options && typeof body.stream_options === "object"
      ? body.stream_options
      : {}),
    include_usage: true,
  };
  out.max_completion_tokens = maxTokens(body, model);
  delete out.max_tokens;
  return out;
}

export function buildResponsesBody(body: any, model: ModelRecord) {
  const out = { ...body, model: model.id };
  out.instructions = withEnvInstructions(body.instructions);
  out.tools = withResponsesReadTool(body.tools);
  out.stream = true;
  const cap = outputCap(model);
  const asked = Number(body.max_output_tokens);
  out.max_output_tokens =
    Number.isFinite(asked) && asked > 0 ? Math.min(asked, cap) : cap;
  return out;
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

async function requestUpstream(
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

function apiError(
  status: number,
  type: string,
  code: string,
  message: string,
  param: string | null = null,
  extra: Record<string, string> = {},
) {
  return Response.json(
    { error: { message, type, param, code } },
    { status, headers: extra },
  );
}

const unauthorized = () =>
  apiError(
    401,
    "authentication_error",
    "invalid_api_key",
    "Incorrect API key provided.",
    null,
    { "www-authenticate": "Bearer" },
  );

const badRequest = (message: string, param: string | null = null) =>
  apiError(400, "invalid_request_error", "invalid_request", message, param);

const modelNotFound = (id: string) =>
  apiError(
    404,
    "invalid_request_error",
    "model_not_found",
    `The model '${id}' does not exist.`,
    "model",
  );

// Erroring the body before the first chunk makes Bun reset the connection
// without sending HTTP headers or a body.
function dropConnection() {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.error();
      },
    }),
  );
}

export function authenticate(req: Request, bypass = BYPASS_API_KEY) {
  if (bypass) return BYPASS_SESSION_KEY;
  const auth = req.headers.get("authorization") ?? "";
  const bearer = /^Bearer\s+(.+)$/i.exec(auth.trim());
  const token = (bearer?.[1] ?? req.headers.get("x-api-key") ?? "").trim();
  return token && API_KEYS.has(token) ? token : undefined;
}

function requireKey(req: Request, ctx: RequestLog) {
  const key = authenticate(req);
  if (key) {
    ctx.apiKey = maskKey(key);
    return key;
  }
  ctx.reason =
    AUTH_MODE === "unconfigured" ? "auth_not_configured" : "invalid_api_key";
  return undefined;
}

function upstreamFailure(err: unknown, ctx?: RequestLog) {
  if (err instanceof UpstreamError) {
    if (ctx) ctx.reason = "catalog_upstream_error";
    return err.toResponse();
  }
  if (ctx) ctx.reason = "catalog_upstream_unreachable";
  const message = errorText(err);
  return apiError(
    502,
    "server_error",
    "upstream_unreachable",
    `Failed to reach upstream: ${message}`,
  );
}

async function parseJsonBody(req: Request, ctx?: RequestLog) {
  let body: any;
  try {
    body = await req.json();
  } catch {
    if (ctx) ctx.reason = "invalid_json";
    return badRequest("Request body must be valid JSON.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    if (ctx) ctx.reason = "invalid_body";
    return badRequest("Request body must be a JSON object.");
  }
  return body;
}

async function handleModels(req: Request, ctx: RequestLog) {
  if (!requireKey(req, ctx)) return unauthorized();
  try {
    const current = await getCatalog(ctx);
    return Response.json(current.payload);
  } catch (err) {
    return upstreamFailure(err, ctx);
  }
}

async function handleModel(req: Request, id: string, ctx: RequestLog) {
  if (!requireKey(req, ctx)) return unauthorized();
  try {
    const current = await getCatalog(ctx);
    const model = current.byId.get(id);
    if (model) return Response.json(exposeModel(model));
    ctx.reason = "model_not_found";
    return modelNotFound(id);
  } catch (err) {
    return upstreamFailure(err, ctx);
  }
}

async function handleHealth(req: Request, ctx: RequestLog) {
  if (!requireKey(req, ctx)) return unauthorized();
  const startedAt = performance.now();
  let res: Response;
  try {
    res = await fetch(IP_URL, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(IP_TIMEOUT),
    });
  } catch (err) {
    const message = errorText(err);
    ctx.reason = "ip_lookup_unreachable";
    logger.error("ip_lookup_failed", {
      requestId: ctx.requestId,
      apiKey: ctx.apiKey,
      endpoint: IP_URL,
      durationMs: elapsedMs(startedAt),
      reason: truncateText(message, 300),
    });
    return apiError(
      502,
      "server_error",
      "ip_lookup_unreachable",
      `Failed to fetch public IP info: ${message}`,
    );
  }
  if (!res.ok) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    ctx.reason = "ip_lookup_failed";
    logger[res.status >= 500 ? "error" : "warn"]("ip_lookup_failed", {
      requestId: ctx.requestId,
      apiKey: ctx.apiKey,
      endpoint: IP_URL,
      upstreamStatus: res.status,
      upstreamStatusText: res.statusText || undefined,
      durationMs: elapsedMs(startedAt),
      bodyPreview: previewBytes(bytes),
    });
    return rawResponse(res.status, res.statusText, res.headers, bytes);
  }
  let json: any;
  try {
    json = await res.json();
  } catch (err) {
    const message = errorText(err);
    ctx.reason = "ip_lookup_invalid";
    logger.error("ip_lookup_failed", {
      requestId: ctx.requestId,
      apiKey: ctx.apiKey,
      endpoint: IP_URL,
      durationMs: elapsedMs(startedAt),
      reason: truncateText(`invalid json: ${message}`, 300),
    });
    return apiError(
      502,
      "server_error",
      "ip_lookup_invalid",
      `Invalid public IP response: ${message}`,
    );
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    ctx.reason = "ip_lookup_invalid";
    logger.error("ip_lookup_failed", {
      requestId: ctx.requestId,
      apiKey: ctx.apiKey,
      endpoint: IP_URL,
      durationMs: elapsedMs(startedAt),
      reason: "response was not a JSON object",
    });
    return apiError(
      502,
      "server_error",
      "ip_lookup_invalid",
      "Invalid public IP response.",
    );
  }
  return Response.json(
    {
      status: "ok",
      ipAddress: json.ipAddress ?? null,
      cityName: json.cityName ?? null,
      countryCode: json.countryCode ?? null,
      asnOrganization: json.asnOrganization ?? null,
    },
    { headers: { "cache-control": "no-store" } },
  );
}

function sseDataLines(text: string) {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    out.push(data);
  }
  return out;
}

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

function streamResponse(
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

function streamChatFromResponses(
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

function mergeToolCalls(acc: any[], deltas: any[]) {
  for (const delta of deltas) {
    const index = delta.index ?? acc.length;
    const slot = (acc[index] ??= {
      id: "",
      type: "function",
      function: { name: "", arguments: "" },
    });
    if (delta.id) slot.id = delta.id;
    if (delta.type) slot.type = delta.type;
    if (delta.function?.name) slot.function.name += delta.function.name;
    if (delta.function?.arguments) {
      slot.function.arguments += delta.function.arguments;
    }
  }
}

async function aggregateChat(
  upstream: Response,
  modelId: string,
  session: Session,
  ctx?: RequestLog,
) {
  let id: string | undefined;
  let created: number | undefined;
  let model: string | undefined;
  let content = "";
  let reasoning = "";
  let finish = "stop";
  let rawUsage: any;
  let usage: Usage | undefined;
  const toolCalls: any[] = [];
  const raw = await upstream.text();

  for (const data of sseDataLines(raw)) {
    let chunk: any;
    try {
      chunk = JSON.parse(data);
    } catch {
      continue;
    }
    if (chunk.id) id = chunk.id;
    if (chunk.created) created = chunk.created;
    if (chunk.model) model = chunk.model;
    if (chunk.usage) {
      rawUsage = chunk.usage;
      usage = usageFromJson(chunk) ?? usage;
    }
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta ?? {};
    if (delta.content) content += delta.content;
    if (delta.reasoning_content) reasoning += delta.reasoning_content;
    if (delta.tool_calls) mergeToolCalls(toolCalls, delta.tool_calls);
    if (choice.finish_reason) finish = choice.finish_reason;
  }

  const usageFields = trackUsage(session, usage);
  if (ctx) ctx.usage = usageFields;
  const message: Record<string, any> = {
    role: "assistant",
    content: toolCalls.length && !content ? null : content,
  };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length) message.tool_calls = toolCalls;
  return Response.json({
    id: id ?? `chatcmpl-${crypto.randomUUID()}`,
    object: "chat.completion",
    created: created ?? Math.floor(Date.now() / 1000),
    model: exposedModelId(model ?? modelId),
    choices: [{ index: 0, message, finish_reason: finish }],
    ...(rawUsage && { usage: rawUsage }),
  });
}

async function aggregateChatFromResponses(
  upstream: Response,
  modelId: string,
  session: Session,
  ctx?: RequestLog,
) {
  const converter = new ResponseToChatStreamConverter(exposedModelId(modelId));
  let id: string | undefined;
  let created: number | undefined;
  let model: string | undefined;
  let content = "";
  let reasoning = "";
  let finish = "stop";
  let rawUsage: any;
  let usage: Usage | undefined;
  const toolCalls: any[] = [];
  const raw = await upstream.text();

  const consume = (chunk: any) => {
    if (chunk.id) id = chunk.id;
    if (chunk.created) created = chunk.created;
    if (chunk.model) model = chunk.model;
    if (chunk.usage) {
      rawUsage = chunk.usage;
      usage = usageFromJson(chunk) ?? usage;
    }
    const choice = chunk.choices?.[0];
    if (!choice) return;
    const delta = choice.delta ?? {};
    if (delta.content) content += delta.content;
    if (delta.reasoning_content) reasoning += delta.reasoning_content;
    if (delta.tool_calls) mergeToolCalls(toolCalls, delta.tool_calls);
    if (choice.finish_reason) finish = choice.finish_reason;
  };

  for (const data of sseDataLines(raw)) {
    let event: any;
    try {
      event = JSON.parse(data);
    } catch {
      continue;
    }
    for (const chunk of converter.convertEvent(event)) consume(chunk);
  }
  for (const chunk of converter.finish()) consume(chunk);

  const usageFields = trackUsage(session, usage);
  if (ctx) ctx.usage = usageFields;
  const message: Record<string, any> = {
    role: "assistant",
    content: toolCalls.length && !content ? null : content,
  };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length) message.tool_calls = toolCalls;
  return Response.json({
    id: id ?? `chatcmpl-${crypto.randomUUID()}`,
    object: "chat.completion",
    created: created ?? Math.floor(Date.now() / 1000),
    model: exposedModelId(model ?? modelId),
    choices: [{ index: 0, message, finish_reason: finish }],
    ...(rawUsage && { usage: rawUsage }),
  });
}

async function aggregateResponses(
  upstream: Response,
  session: Session,
  ctx?: RequestLog,
) {
  let finalResponse: any;
  let usage: Usage | undefined;
  const raw = await upstream.text();

  for (const data of sseDataLines(raw)) {
    let event: any;
    try {
      event = JSON.parse(data);
    } catch {
      continue;
    }
    const found = usageFromJson(event);
    if (found) usage = found;
    if (
      event?.response &&
      ["response.completed", "response.incomplete", "response.failed"].includes(
        event.type,
      )
    ) {
      finalResponse = event.response;
      const foundFinal = usageFromJson(event.response);
      if (foundFinal) usage = foundFinal;
    }
  }

  if (!finalResponse) {
    try {
      const json = JSON.parse(raw);
      if (json && typeof json === "object") {
        finalResponse = json;
        const found = usageFromJson(json);
        if (found) usage = found;
      }
    } catch {}
  }

  const usageFields = trackUsage(session, usage);
  if (ctx) ctx.usage = usageFields;
  if (!finalResponse) {
    if (ctx) ctx.reason = "invalid_upstream_stream";
    logger.error("upstream_stream_invalid", {
      requestId: ctx?.requestId,
      apiKey: ctx?.apiKey,
      endpoint: "/responses",
      ...(ctx?.model ? { model: ctx.model } : {}),
      ...(ctx?.stream !== undefined ? { stream: ctx.stream } : {}),
      bodyPreview: previewText(raw),
    });
    return apiError(
      502,
      "server_error",
      "upstream_error",
      "Upstream stream ended without a final response.",
    );
  }
  maskModelIds(finalResponse);
  return Response.json(finalResponse);
}

async function handleChat(req: Request, ctx: RequestLog) {
  const key = requireKey(req, ctx);
  if (!key) return unauthorized();
  const body = await parseJsonBody(req, ctx);
  if (body instanceof Response) return body;
  ctx.stream = body.stream === true;
  if (typeof body.model === "string" && body.model) ctx.model = body.model;
  if (typeof body.model !== "string" || !body.model) {
    ctx.reason = "missing_model";
    return badRequest("Missing required field: model", "model");
  }
  if (!Array.isArray(body.messages) || !body.messages.length) {
    ctx.reason = "invalid_messages";
    return badRequest("messages must be a non-empty array", "messages");
  }
  let current: Catalog;
  try {
    current = await getCatalog(ctx);
  } catch (err) {
    return upstreamFailure(err, ctx);
  }
  const model = current.byId.get(body.model);
  if (!model) {
    ctx.reason = "model_not_found";
    return modelNotFound(body.model);
  }

  const responsesNative = usesResponsesApi(model);
  const result: any = await requestUpstream(
    key,
    responsesNative ? "/responses" : "/chat/completions",
    responsesNative
      ? buildResponsesBody(chatToResponsesBody(body), model)
      : buildChatBody(body, model),
    req.signal,
    ctx,
  );
  if (result.error) return result.error;
  if (responsesNative) {
    return body.stream === true
      ? streamChatFromResponses(result.res, body.model, result.session, ctx)
      : aggregateChatFromResponses(
          result.res,
          body.model,
          result.session,
          ctx,
        );
  }
  return body.stream === true
    ? streamResponse(result.res, result.session, ctx)
    : aggregateChat(result.res, model.id, result.session, ctx);
}

async function handleResponses(req: Request, ctx: RequestLog) {
  const key = requireKey(req, ctx);
  if (!key) return unauthorized();
  const body = await parseJsonBody(req, ctx);
  if (body instanceof Response) return body;
  ctx.stream = body.stream === true;
  if (typeof body.model === "string" && body.model) ctx.model = body.model;
  if (typeof body.model !== "string" || !body.model) {
    ctx.reason = "missing_model";
    return badRequest("Missing required field: model", "model");
  }
  let current: Catalog;
  try {
    current = await getCatalog(ctx);
  } catch (err) {
    return upstreamFailure(err, ctx);
  }
  const model = current.byId.get(body.model);
  if (!model) {
    ctx.reason = "model_not_found";
    return modelNotFound(body.model);
  }

  const result: any = await requestUpstream(
    key,
    "/responses",
    buildResponsesBody(body, model),
    req.signal,
    ctx,
  );
  if (result.error) return result.error;
  return body.stream === true
    ? streamResponse(result.res, result.session, ctx)
    : aggregateResponses(result.res, result.session, ctx);
}

const DEFAULT_TEXT = readFileSync(
  new URL("./media/default.txt", import.meta.url),
  "utf8",
);

type BunServerLike = {
  timeout?: (req: Request, seconds: number) => void;
};

export async function handler(req: Request, server?: BunServerLike) {
  const { pathname } = new URL(req.url);
  const ctx: RequestLog = {
    requestId: crypto.randomUUID().slice(0, 8),
    startedAt: performance.now(),
    method: req.method,
    path: pathname,
  };
  let response: Response;
  try {
    if (req.method === "GET" && pathname === "/") {
      response = new Response(DEFAULT_TEXT, {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    } else if (req.method === "GET" && pathname === "/health") {
      response = await handleHealth(req, ctx);
    } else if (req.method === "GET" && pathname === "/v1/models") {
      response = await handleModels(req, ctx);
    } else if (req.method === "GET" && pathname.startsWith("/v1/models/")) {
      const id = decodeURIComponent(pathname.slice("/v1/models/".length));
      response = await handleModel(req, id, ctx);
    } else if (req.method === "POST" && pathname === "/v1/chat/completions") {
      server?.timeout?.(req, 0); // Bun idle timeout would cut long SSE
      response = await handleChat(req, ctx);
    } else if (req.method === "POST" && pathname === "/v1/responses") {
      server?.timeout?.(req, 0);
      response = await handleResponses(req, ctx);
    } else {
      return dropConnection();
    }
  } catch (err) {
    ctx.reason = "unhandled_exception";
    logger.error("handler_exception", {
      requestId: ctx.requestId,
      method: ctx.method,
      path: ctx.path,
      ...(ctx.apiKey ? { apiKey: ctx.apiKey } : {}),
      ...(ctx.model ? { model: ctx.model } : {}),
      ...(ctx.stream !== undefined ? { stream: ctx.stream } : {}),
      durationMs: elapsedMs(ctx.startedAt),
      error: truncateText(errorText(err), 300),
      ...(err instanceof Error && err.stack
        ? { stack: truncateText(err.stack, 1200) }
        : {}),
    });
    response = apiError(
      500,
      "server_error",
      "internal_error",
      "Internal server error.",
    );
  }
  logRequestCompleted(ctx, response.status);
  return response;
}
