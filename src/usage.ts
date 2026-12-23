// Token usage extraction and accounting.
import type { Session, Usage, UsageFields } from "./types.ts";

export function trackUsage(session: Session, usage?: Usage): UsageFields {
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
