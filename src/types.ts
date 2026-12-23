// Shared types for the ZenModule gateway.

export type Usage = { input: number; output: number; total: number };

export type UsageFields = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  usageMissing?: boolean;
  sessionId: string;
  sessionTokens: number;
  rotateAtTokens: number;
};

export type RequestLog = {
  requestId: string;
  startedAt: number;
  method: string;
  path: string;
  apiKey?: string;
  model?: string;
  stream?: boolean;
  endpoint?: string;
  sessionId?: string;
  attempts?: number;
  reason?: string;
  usage?: UsageFields;
};

export type Session = {
  id: string;
  createdAt: number;
  tokens: number;
  rotateAt: number;
};

export type ModelRecord = Record<string, any>;
