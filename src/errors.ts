// OpenAI-style errors and raw upstream response helpers.
import { errorText } from "./logger.ts";
import type { RequestLog } from "./types.ts";

export class UpstreamError extends Error {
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

export function safeHeaders(source: Headers) {
  const out = new Headers();
  for (const [name, value] of source) {
    if (!HOP_BY_HOP.has(name.toLowerCase())) out.set(name, value);
  }
  return out;
}

export function rawResponse(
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

export function apiError(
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

export const unauthorized = () =>
  apiError(
    401,
    "authentication_error",
    "invalid_api_key",
    "Incorrect API key provided.",
    null,
    { "www-authenticate": "Bearer" },
  );

export const badRequest = (message: string, param: string | null = null) =>
  apiError(400, "invalid_request_error", "invalid_request", message, param);

export const modelNotFound = (id: string) =>
  apiError(
    404,
    "invalid_request_error",
    "model_not_found",
    `The model '${id}' does not exist.`,
    "model",
  );

// Erroring the body before the first chunk makes Bun reset the connection
// without sending HTTP headers or a body.
export function dropConnection() {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.error();
      },
    }),
  );
}

export function upstreamFailure(err: unknown, ctx?: RequestLog) {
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
