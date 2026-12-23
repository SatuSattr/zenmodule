// Upstream request shaping: env prompt, read tool, and token caps.
import { DEFAULT_OUTPUT_CAP } from "./config.ts";
import type { ModelRecord } from "./types.ts";

export const readTool = {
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

export const responsesReadTool = {
  type: "function",
  name: "read",
  description: "Read the contents of a file.",
  parameters: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
};

export function systemPrompt(cwd = "none") {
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
