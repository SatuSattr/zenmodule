// Aggregate upstream SSE streams into non-streaming JSON responses.
import { logger, previewText } from "./logger.ts";
import { apiError } from "./errors.ts";
import type { RequestLog, Session, Usage } from "./types.ts";
import { trackUsage, usageFromJson } from "./usage.ts";
import { exposedModelId, maskModelIds } from "./models.ts";
import { ResponseToChatStreamConverter } from "../chat-responses.ts";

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

export async function aggregateChat(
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

export async function aggregateChatFromResponses(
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

export async function aggregateResponses(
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
