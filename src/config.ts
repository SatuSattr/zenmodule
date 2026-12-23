// Environment configuration, exported once at module startup.
import { logger, type LogFields } from "./logger.ts";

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

export const BASE = envUrl("ZEN_BASE", "https://opencode.ai/inference/openai/v1");
export const VERSION_URL = envString(
  "ZEN_VERSION_URL",
  "https://raw.githubusercontent.com/anomalyco/opencode/refs/heads/dev/package.json",
);
// shortcut: the dev branch can lag the latest release and raw GitHub is rate
// limited; the free tier only checks the UA shape, so a plausible version is enough.
export const FALLBACK_VERSION = envString("ZEN_FALLBACK_VERSION", "2.3.0");
export const VERSION_TIMEOUT = envInt("ZEN_VERSION_TIMEOUT_MS", 3000, 1);
export const VERSION_CACHE = envInt("ZEN_VERSION_CACHE_MS", 10 * 60_000);
export const VERSION_RETRY = envInt("ZEN_VERSION_RETRY_MS", 30_000);
export const SEMVER = envRegex(
  "ZEN_SEMVER_PATTERN",
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
);

export const MODELS_TTL = envInt("ZEN_MODELS_TTL_MS", 5 * 60_000);
export const MODELS_TIMEOUT = envInt("ZEN_MODELS_TIMEOUT_MS", 10_000, 1);
export const SESSION_MAX_AGE = envInt("ZEN_SESSION_MAX_AGE_MS", 35 * 60_000, 1);
export const ROTATE_MIN = envInt("ZEN_ROTATE_MIN_TOKENS", 2_000_000, 1);
export const ROTATE_MAX = Math.max(
  ROTATE_MIN,
  envInt("ZEN_ROTATE_MAX_TOKENS", 4_000_000, 1),
);
export const FREE_LIMIT_RETRIES = envInt("ZEN_FREE_LIMIT_RETRIES", 2);
export const WARMUP_TIMEOUT = envInt("ZEN_WARMUP_TIMEOUT_MS", 20_000, 1);
export const HEARTBEAT_MS = envInt("ZEN_HEARTBEAT_MS", 10_000, 1);
export const DEFAULT_OUTPUT_CAP = envInt("ZEN_DEFAULT_OUTPUT_CAP", 32_000, 1);
export const OFFICIAL_BASE = envUrl(
  "ZEN_OFFICIAL_BASE",
  "https://opencode.ai/inference/openai/v1",
);
export const IP_URL = envUrl("ZEN_IP_URL", "https://free.freeipapi.com/api/v1/json");
export const IP_TIMEOUT = envInt("ZEN_IP_TIMEOUT_MS", 5000, 1);
// shortcut: Vercel Hobby hard-caps a function invocation at 300s; heartbeats
// avoid idle cutoffs, and longer generations need a non-Vercel Bun host.
export const STREAM_HEARTBEAT_HEADER = { "x-accel-buffering": "no" };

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
export const BYPASS_SESSION_KEY = "__zenmodule_bypass__";

export const AUTH_MODE = BYPASS_API_KEY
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
