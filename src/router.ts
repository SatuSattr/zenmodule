// Request router and top-level error handling.
import { readFileSync } from "node:fs";
import {
  handleChat,
  handleHealth,
  handleModel,
  handleModels,
  handleResponses,
} from "./handlers.ts";
import { apiError, dropConnection } from "./errors.ts";
import {
  elapsedMs,
  errorText,
  logger,
  logRequestCompleted,
  truncateText,
} from "./logger.ts";
import type { RequestLog } from "./types.ts";

const DEFAULT_TEXT = readFileSync(
  new URL("../media/default.txt", import.meta.url),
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
