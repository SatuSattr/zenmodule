// Public module facade. Implementation lives in ./src.
export {
  envString,
  envUrl,
  envInt,
  envRegex,
  envBool,
  API_KEYS,
  BYPASS_API_KEY,
} from "./src/config.ts";
export {
  logger,
  type LogLevel,
  type LogFields,
} from "./src/logger.ts";
export { maskKey, authenticate } from "./src/auth.ts";
export type { RequestLog, Session, ModelRecord } from "./src/types.ts";
export { parseVersion, agentVersion, upstreamFetch } from "./src/upstream.ts";
export {
  sessionTime,
  newSession,
  sessions,
  readySession,
  rotateSession,
} from "./src/sessions.ts";
export { usageFromJson } from "./src/usage.ts";
export {
  exposedModelId,
  usesResponsesApi,
  exposeModel,
  isFreeOpenAIModel,
  getCatalog,
  resetCatalogForTests,
} from "./src/models.ts";
export {
  withEnv,
  withEnvInstructions,
  withReadTool,
  withResponsesReadTool,
  maxTokens,
  buildChatBody,
  buildResponsesBody,
} from "./src/shaping.ts";
export { handler } from "./src/router.ts";
