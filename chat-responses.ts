// Conversions between OpenAI Chat Completions and Responses API shapes.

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

function convertUserContent(content: unknown) {
  if (typeof content === "string") {
    return [{ type: "input_text", text: content }];
  }
  if (!Array.isArray(content)) return undefined;
  const parts: any[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push({ type: "input_text", text: part });
      continue;
    }
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" || part.type === "input_text") {
      parts.push({ type: "input_text", text: String(part.text ?? "") });
    } else if (part.type === "image_url") {
      const image = part.image_url;
      const url = typeof image === "string" ? image : image?.url;
      if (url) {
        parts.push({
          type: "input_image",
          image_url: url,
          ...(image?.detail ? { detail: image.detail } : {}),
        });
      }
    } else if (part.type === "input_image" || part.type === "input_file") {
      parts.push(part);
    } else if (part.type === "file") {
      const file = part.file ?? {};
      const converted: any = { type: "input_file" };
      if (file.file_id) converted.file_id = file.file_id;
      if (file.file_data) converted.file_data = file.file_data;
      if (file.filename) converted.filename = file.filename;
      if (converted.file_id || converted.file_data) parts.push(converted);
    } else if (typeof part.text === "string") {
      parts.push({ type: "input_text", text: part.text });
    }
  }
  return parts;
}

function convertChatTool(tool: any) {
  if (!tool || typeof tool !== "object") return tool;
  if (tool.type === "function" && tool.function) {
    const fn = tool.function;
    return {
      type: "function",
      name: fn.name,
      ...(fn.description !== undefined ? { description: fn.description } : {}),
      ...(fn.parameters !== undefined ? { parameters: fn.parameters } : {}),
      ...(fn.strict !== undefined ? { strict: fn.strict } : {}),
    };
  }
  return tool;
}

function convertToolChoice(choice: any) {
  if (choice && typeof choice === "object" && choice.type === "function") {
    if (choice.function?.name) {
      return { type: "function", name: choice.function.name };
    }
  }
  return choice;
}

function convertResponseFormat(format: any) {
  if (!format || typeof format !== "object") return undefined;
  if (format.type === "json_schema" && format.json_schema) {
    const schema = format.json_schema;
    return {
      type: "json_schema",
      name: schema.name,
      ...(schema.description !== undefined
        ? { description: schema.description }
        : {}),
      schema: schema.schema,
      ...(schema.strict !== undefined ? { strict: schema.strict } : {}),
    };
  }
  if (format.type === "json_object") return { type: "json_object" };
  if (format.type === "text") return { type: "text" };
  return undefined;
}

export function chatToResponsesBody(body: any) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const systemTexts: string[] = [];
  const input: any[] = [];

  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    if (message.role === "system" || message.role === "developer") {
      const text = contentText(message.content);
      if (text) systemTexts.push(text);
      continue;
    }
    if (message.role === "user") {
      const content = convertUserContent(message.content);
      if (content !== undefined) input.push({ role: "user", content });
      continue;
    }
    if (message.role === "assistant") {
      const text = contentText(message.content);
      if (text) {
        input.push({
          role: "assistant",
          content: [{ type: "output_text", text }],
        });
      }
      if (Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          if (!call || typeof call !== "object") continue;
          const fn = call.function ?? {};
          input.push({
            type: "function_call",
            call_id: call.id ?? `call_${crypto.randomUUID()}`,
            name: fn.name ?? "",
            arguments:
              typeof fn.arguments === "string"
                ? fn.arguments
                : JSON.stringify(fn.arguments ?? {}),
          });
        }
      }
      continue;
    }
    if (message.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: message.tool_call_id ?? message.call_id ?? "",
        output: contentText(message.content),
      });
      continue;
    }
    if (message.role === "function") {
      input.push({
        type: "function_call_output",
        call_id: message.name ?? message.tool_call_id ?? "",
        output: contentText(message.content),
      });
    }
  }

  const out: any = { input };
  const instructions = [
    typeof body.instructions === "string" ? body.instructions : "",
    systemTexts.join("\n\n"),
  ]
    .filter(Boolean)
    .join("\n\n");
  if (instructions) out.instructions = instructions;

  if (Array.isArray(body.tools)) {
    out.tools = body.tools.map(convertChatTool);
  }
  if (body.tool_choice !== undefined) {
    out.tool_choice = convertToolChoice(body.tool_choice);
  }
  if (body.parallel_tool_calls !== undefined) {
    out.parallel_tool_calls = body.parallel_tool_calls;
  }
  if (typeof body.temperature === "number") out.temperature = body.temperature;
  if (typeof body.top_p === "number") out.top_p = body.top_p;

  const asked = Number(body.max_completion_tokens ?? body.max_tokens);
  if (Number.isFinite(asked) && asked > 0) out.max_output_tokens = asked;

  const format = convertResponseFormat(body.response_format);
  if (format || (body.text && typeof body.text === "object")) {
    out.text = {
      ...(body.text && typeof body.text === "object" ? body.text : {}),
      ...(format ? { format } : {}),
    };
  }

  const reasoning =
    body.reasoning && typeof body.reasoning === "object"
      ? body.reasoning
      : typeof body.reasoning_effort === "string" && body.reasoning_effort
        ? { effort: body.reasoning_effort }
        : undefined;
  if (reasoning) out.reasoning = reasoning;

  if (typeof body.user === "string" && body.user) out.user = body.user;
  if (body.metadata && typeof body.metadata === "object") {
    out.metadata = body.metadata;
  }
  if (typeof body.store === "boolean") out.store = body.store;
  if (Array.isArray(body.include)) out.include = body.include;

  return out;
}

export function responsesUsageToChat(usage: any) {
  if (!usage || typeof usage !== "object") return undefined;
  const input = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0) || 0;
  const output = Number(usage.output_tokens ?? usage.completion_tokens ?? 0) || 0;
  const total = Number(usage.total_tokens) || input + output;
  const converted: any = {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: total,
  };
  const cached = usage.input_tokens_details?.cached_tokens;
  if (cached !== undefined) {
    converted.prompt_tokens_details = { cached_tokens: cached };
  }
  const reasoning = usage.output_tokens_details?.reasoning_tokens;
  if (reasoning !== undefined) {
    converted.completion_tokens_details = { reasoning_tokens: reasoning };
  }
  return converted;
}

export type ChatChunk = {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: Record<string, any>;
    finish_reason?: string | null;
  }>;
  usage?: any;
  encrypted_reasoning?: { id: string; encrypted_content: string };
};

export class ResponseToChatStreamConverter {
  responseId: string;
  model: string;
  created: number;
  private toolCallIndex = 0;
  private toolIndexes = new Map<string | number, number>();
  private hasEmittedRole = false;
  private hasTextDelta = false;
  private hasToolDelta = false;
  private finalized = false;
  private encryptedReasoning?: { id: string; encrypted_content: string };

  constructor(model: string) {
    this.model = model;
    this.created = Math.floor(Date.now() / 1000);
    this.responseId = `chatcmpl-${crypto.randomUUID()}`;
  }

  private updateResponse(response: any) {
    if (!response || typeof response !== "object") return;
    if (response.id) this.responseId = response.id;
    if (typeof response.created_at === "number") {
      this.created = response.created_at;
    }
    if (Array.isArray(response.output)) {
      const item = response.output.find(
        (entry: any) =>
          entry?.type === "reasoning" && entry.encrypted_content,
      );
      if (item) {
        this.encryptedReasoning = {
          id: item.id,
          encrypted_content: item.encrypted_content,
        };
      }
    }
  }

  private base() {
    return {
      id: this.responseId,
      object: "chat.completion.chunk" as const,
      created: this.created,
      model: this.model,
    };
  }

  private roleChunk(): ChatChunk | undefined {
    if (this.hasEmittedRole) return undefined;
    this.hasEmittedRole = true;
    return {
      ...this.base(),
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: "", refusal: null },
        },
      ],
    };
  }

  private textChunks(text: string) {
    const chunks: ChatChunk[] = [];
    const role = this.roleChunk();
    if (role) chunks.push(role);
    chunks.push({
      ...this.base(),
      choices: [{ index: 0, delta: { content: text } }],
    });
    this.hasTextDelta = true;
    return chunks;
  }

  private reasoningChunks(text: string) {
    const chunks: ChatChunk[] = [];
    const role = this.roleChunk();
    if (role) chunks.push(role);
    chunks.push({
      ...this.base(),
      choices: [{ index: 0, delta: { reasoning_content: text } }],
    });
    return chunks;
  }

  private toolStartChunk(
    index: number,
    id: string,
    name: string,
    initialArguments = "",
  ): ChatChunk {
    this.hasToolDelta = true;
    return {
      ...this.base(),
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index,
                id,
                type: "function",
                function: { name, arguments: initialArguments },
              },
            ],
          },
        },
      ],
    };
  }

  private toolDeltaChunk(index: number, delta: string): ChatChunk {
    return {
      ...this.base(),
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index, function: { arguments: delta } }],
          },
        },
      ],
    };
  }

  private registerToolCall(
    item: any,
    outputIndex?: number,
  ): { index: number; id: string; chunk: ChatChunk } {
    const index = this.toolCallIndex++;
    const id =
      item.call_id || item.id || `call_${crypto.randomUUID()}`;
    for (const key of [item.id, item.call_id, outputIndex]) {
      if (key !== undefined && key !== null) this.toolIndexes.set(key, index);
    }
    const chunk = this.toolStartChunk(
      index,
      id,
      item.name ?? "",
      typeof item.arguments === "string" ? item.arguments : "",
    );
    return { index, id, chunk };
  }

  convertEvent(event: any): ChatChunk[] {
    const e: any = event;
    if (e?.response) this.updateResponse(e.response);

    if (
      e?.type === "response.output_text.delta" &&
      typeof e?.delta === "string"
    ) {
      return e.delta ? this.textChunks(e.delta) : [];
    }

    if (
      typeof e?.type === "string" &&
      e.type.startsWith("response.reasoning") &&
      e.type.endsWith(".delta") &&
      typeof e?.delta === "string"
    ) {
      return e.delta ? this.reasoningChunks(e.delta) : [];
    }

    if (
      e?.type === "response.output_item.added" &&
      e?.item?.type === "function_call"
    ) {
      const { chunk } = this.registerToolCall(e.item, e.output_index);
      return [chunk];
    }

    if (e?.type === "response.function_call_arguments.delta") {
      const delta = typeof e.delta === "string" ? e.delta : "";
      const key = e.item_id ?? e.call_id ?? e.output_index;
      const index =
        key !== undefined && key !== null ? this.toolIndexes.get(key) : undefined;
      return delta && index !== undefined
        ? [this.toolDeltaChunk(index, delta)]
        : [];
    }

    if (
      e?.type === "response.completed" ||
      e?.type === "response.incomplete" ||
      e?.type === "response.failed"
    ) {
      return this.finalize(e.response);
    }

    return [];
  }

  private finalize(response: any): ChatChunk[] {
    if (this.finalized) return [];
    this.finalized = true;
    this.updateResponse(response);
    const chunks: ChatChunk[] = [];

    if (!this.hasTextDelta && Array.isArray(response?.output)) {
      for (const item of response.output) {
        if (item?.type === "message" && Array.isArray(item.content)) {
          const text = item.content
            .filter((part: any) => part?.type === "output_text")
            .map((part: any) => part.text ?? "")
            .join("");
          if (text) chunks.push(...this.textChunks(text));
        }
      }
    }
    if (!this.hasToolDelta && Array.isArray(response?.output)) {
      for (const item of response.output) {
        if (item?.type === "function_call") {
          const { chunk } = this.registerToolCall(item);
          chunks.push(chunk);
        }
      }
    }

    let finishReason = "stop";
    if (this.hasToolDelta) {
      finishReason = "tool_calls";
    } else if (response?.status === "incomplete") {
      finishReason =
        response.incomplete_details?.reason === "content_filter"
          ? "content_filter"
          : "length";
    }

    const finishChunk: ChatChunk = {
      ...this.base(),
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    };
    if (this.encryptedReasoning) {
      finishChunk.encrypted_reasoning = this.encryptedReasoning;
    }
    chunks.push(finishChunk);

    const usage = responsesUsageToChat(response?.usage);
    if (usage) {
      chunks.push({
        ...this.base(),
        choices: [],
        usage,
      });
    }
    return chunks;
  }

  finish(): ChatChunk[] {
    if (this.finalized) return [];
    this.finalized = true;
    const finishChunk: ChatChunk = {
      ...this.base(),
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: this.hasToolDelta ? "tool_calls" : "stop",
        },
      ],
    };
    if (this.encryptedReasoning) {
      finishChunk.encrypted_reasoning = this.encryptedReasoning;
    }
    return [finishChunk];
  }
}
