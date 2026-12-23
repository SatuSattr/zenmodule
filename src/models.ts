// Free model catalog, filtering, and exposed model masking.
import {
  BASE,
  MODELS_TIMEOUT,
  MODELS_TTL,
  OFFICIAL_BASE,
} from "./config.ts";
import {
  elapsedMs,
  errorText,
  logger,
  previewBytes,
  truncateText,
} from "./logger.ts";
import { UpstreamError } from "./errors.ts";
import { requestHeaders, upstreamFetch } from "./upstream.ts";
import type { ModelRecord, RequestLog } from "./types.ts";

export function exposedModelId(id: string) {
  return id.replace(/-free$/, "");
}

export function usesResponsesApi(model: ModelRecord) {
  const api = model?.api;
  return !!(
    api &&
    typeof api === "object" &&
    api.responses &&
    !api["chat-completions"]
  );
}

const CHAT_SDK = {
  aisdk: "@ai-sdk/openai-compatible",
  opencodeai: "@opencode/ai/providers/openai-compatible",
};

// Responses-only models are shown as chat-completions models in the catalog;
// the request translator is separate and still uses the raw upstream record.
export function exposeModel(model: ModelRecord) {
  const exposed: ModelRecord = { ...model, id: exposedModelId(model.id) };
  if (typeof exposed.name === "string") {
    exposed.name = exposed.name.replace(/\s*\bfree\b\s*/gi, " ").trim();
  }
  if (typeof exposed.family === "string") {
    exposed.family = exposed.family
      .replace(/(^|[-_\s])free(?=$|[-_\s])/gi, "")
      .replace(/^[-_\s]+|[-_\s]+$/g, "");
  }
  const apis = model.api;
  if (
    apis &&
    typeof apis === "object" &&
    !apis["chat-completions"] &&
    apis.responses
  ) {
    const { responses, ...rest } = apis;
    const chatApi = {
      ...responses,
      ...(responses.sdk && typeof responses.sdk === "object"
        ? { sdk: { ...responses.sdk, ...CHAT_SDK } }
        : {}),
    };
    exposed.api = { ...rest, "chat-completions": chatApi };
    if (!exposed.recommended_api || exposed.recommended_api === "responses") {
      exposed.recommended_api = "chat-completions";
    }
  }
  return exposed;
}

export function maskModelIds(value: unknown) {
  let changed = false;
  if (Array.isArray(value)) {
    for (const item of value) if (maskModelIds(item)) changed = true;
  } else if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const [key, item] of Object.entries(record)) {
      if (key === "model" && typeof item === "string") {
        const masked = exposedModelId(item);
        if (masked !== item) {
          record[key] = masked;
          changed = true;
        }
      } else if (maskModelIds(item)) {
        changed = true;
      }
    }
  }
  return changed;
}

function isOpenAIBase(value: unknown, base: string) {
  if (typeof value !== "string") return false;
  const url = value.replace(/\/+$/, "");
  return url === base || url === OFFICIAL_BASE;
}

export function isFreeOpenAIModel(model: ModelRecord, base = BASE) {
  const inputPrice = model?.cost?.text?.input?.price;
  const outputPrice = model?.cost?.text?.output?.price;
  if (inputPrice !== 0) return false;
  if (outputPrice !== undefined && outputPrice !== 0) return false;
  return Object.entries(model?.api ?? {}).some(
    ([key, api]) =>
      (key === "chat-completions" || key === "responses") &&
      api !== null &&
      typeof api === "object" &&
      isOpenAIBase((api as any).base_url, base),
  );
}

type Catalog = {
  expires: number;
  payload: { object: string; data: ModelRecord[]; [key: string]: unknown };
  byId: Map<string, ModelRecord>;
};

let catalog: Catalog | undefined;
let catalogLoading: Promise<Catalog> | undefined;

async function loadModels(ctx?: RequestLog): Promise<Catalog> {
  const startedAt = performance.now();
  try {
    const res = await upstreamFetch("GET", "/models", {
      headers: await requestHeaders(),
      signal: AbortSignal.timeout(MODELS_TIMEOUT),
    });
    if (!res.ok) {
      const bodyBytes = new Uint8Array(await res.arrayBuffer());
      const err = new UpstreamError(
        res.status,
        res.statusText,
        res.headers,
        bodyBytes,
      );
      logger[res.status >= 500 ? "error" : "warn"]("catalog_fetch_failed", {
        requestId: ctx?.requestId,
        upstreamStatus: res.status,
        upstreamStatusText: res.statusText || undefined,
        durationMs: elapsedMs(startedAt),
        bodyPreview: previewBytes(bodyBytes),
      });
      throw err;
    }
    const json = await res.json();
    const upstreamModels = Array.isArray(json?.data) ? json.data.length : 0;
    const freeModels: ModelRecord[] = Array.isArray(json?.data)
      ? json.data.filter((model: ModelRecord) => isFreeOpenAIModel(model))
      : [];
    const data: ModelRecord[] = freeModels.map((model) => exposeModel(model));
    const payload = {
      ...(json && typeof json === "object" && !Array.isArray(json) ? json : {}),
      object: typeof json?.object === "string" ? json.object : "list",
      data,
    };
    catalog = {
      expires: Date.now() + MODELS_TTL,
      payload,
      byId: new Map(
        freeModels.map((model) => [exposedModelId(model.id), model]),
      ),
    };
    logger.info("catalog_loaded", {
      requestId: ctx?.requestId,
      upstreamModels,
      freeModels: data.length,
      durationMs: elapsedMs(startedAt),
      cacheTtlMs: MODELS_TTL,
    });
    return catalog;
  } catch (err) {
    if (!(err instanceof UpstreamError)) {
      logger.error("catalog_fetch_failed", {
        requestId: ctx?.requestId,
        durationMs: elapsedMs(startedAt),
        reason: truncateText(errorText(err), 300),
      });
    }
    throw err;
  }
}

export async function getCatalog(ctx?: RequestLog) {
  if (catalog && Date.now() < catalog.expires) return catalog;
  if (!catalogLoading) {
    catalogLoading = loadModels(ctx).finally(() => {
      catalogLoading = undefined;
    });
  }
  return catalogLoading;
}

export function resetCatalogForTests() {
  catalog = undefined;
  catalogLoading = undefined;
}
