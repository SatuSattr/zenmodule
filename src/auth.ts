// API key authentication.
import {
  API_KEYS,
  AUTH_MODE,
  BYPASS_API_KEY,
  BYPASS_SESSION_KEY,
} from "./config.ts";
import type { RequestLog } from "./types.ts";

export function maskKey(key: string) {
  if (key === BYPASS_SESSION_KEY) return "bypass";
  if (key.length <= 10) return "***";
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}

export function authenticate(req: Request, bypass = BYPASS_API_KEY) {
  if (bypass) return BYPASS_SESSION_KEY;
  const auth = req.headers.get("authorization") ?? "";
  const bearer = /^Bearer\s+(.+)$/i.exec(auth.trim());
  const token = (bearer?.[1] ?? req.headers.get("x-api-key") ?? "").trim();
  return token && API_KEYS.has(token) ? token : undefined;
}

export function requireKey(req: Request, ctx: RequestLog) {
  const key = authenticate(req);
  if (key) {
    ctx.apiKey = maskKey(key);
    return key;
  }
  ctx.reason =
    AUTH_MODE === "unconfigured" ? "auth_not_configured" : "invalid_api_key";
  return undefined;
}
