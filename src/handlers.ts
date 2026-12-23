// HTTP endpoint handlers for models, health, chat, and responses.
import { IP_TIMEOUT, IP_URL } from "./config.ts";
import { requireKey } from "./auth.ts";
import {
  apiError,
  badRequest,
  modelNotFound,
  rawResponse,
  unauthorized,
  upstreamFailure,
} from "./errors.ts";
import {
  elapsedMs,
  errorText,
  logger,
  previewBytes,
  truncateText,
} from "./logger.ts";
import { exposeModel, getCatalog, usesResponsesApi } from "./models.ts";
import { buildChatBody, buildResponsesBody } from "./shaping.ts";
import { requestUpstream } from "./upstream.ts";
import { streamChatFromResponses, streamResponse } from "./streaming.ts";
import {
  aggregateChat,
  aggregateChatFromResponses,
  aggregateResponses,
} from "./aggregate.ts";
import { chatToResponsesBody } from "../chat-responses.ts";
import type { RequestLog } from "./types.ts";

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

export async function handleModels(req: Request, ctx: RequestLog) {
  if (!requireKey(req, ctx)) return unauthorized();
  try {
    const current = await getCatalog(ctx);
    return Response.json(current.payload);
  } catch (err) {
    return upstreamFailure(err, ctx);
  }
}

export async function handleModel(req: Request, id: string, ctx: RequestLog) {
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

export async function handleHealth(req: Request, ctx: RequestLog) {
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

export async function handleChat(req: Request, ctx: RequestLog) {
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

export async function handleResponses(req: Request, ctx: RequestLog) {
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
