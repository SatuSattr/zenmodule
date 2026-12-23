// In-memory OpenCode session management and rotation.
import { ROTATE_MAX, ROTATE_MIN, SESSION_MAX_AGE } from "./config.ts";
import { logger } from "./logger.ts";
import { maskKey } from "./auth.ts";
import type { RequestLog, Session } from "./types.ts";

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
