import { afterAll, beforeEach, expect, test } from "bun:test";
import OpenAI from "openai";
import {
  ResponseToChatStreamConverter,
  chatToResponsesBody,
} from "./chat-responses.ts";

const KEY = "sk-zenmodule-test-key";
const VERSION = "4.5.6";

const upstreamState = {
  chatMode: "text" as "text" | "tools",
  freeLimitLeft: 0,
  freeLimitPath: "",
  customError: null as null | {
    path: string;
    status: number;
    headers: Record<string, string>;
    body: string;
  },
  modelsError: null as null | { status: number; headers: Record<string, string>; body: string },
  ipError: null as null | { status: number; headers: Record<string, string>; body: string },
  requests: [] as Array<{
    path: string;
    headers: Headers;
    body: any;
  }>,
};

function resetUpstream() {
  upstreamState.chatMode = "text";
  upstreamState.freeLimitLeft = 0;
  upstreamState.freeLimitPath = "";
  upstreamState.customError = null;
  upstreamState.modelsError = null;
  upstreamState.ipError = null;
  upstreamState.requests = [];
}

function freeLimitBody() {
  return JSON.stringify({
    type: "error",
    error: {
      type: "FreeUsageLimitError",
      message: "Free usage limit reached.",
    },
  });
}

function sse(events: unknown[]) {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

function chatEvents(mode: "text" | "tools") {
  if (mode === "tools") {
    return [
      {
        id: "chatcmpl-tools",
        created: 1794802500,
        model: "dummy-free",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: "read", arguments: "" },
                },
              ],
            },
          },
        ],
      },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, function: { arguments: '{"path":"a' } },
              ],
            },
          },
        ],
      },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, function: { arguments: '.txt"}' } }],
            },
          },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      { choices: [], usage: { prompt_tokens: 5, completion_tokens: 3 } },
    ];
  }
  return [
    {
      id: "chatcmpl-1",
      created: 1794802500,
      model: "dummy-free",
      choices: [{ index: 0, delta: { role: "assistant", content: "halo " } }],
    },
    { choices: [{ index: 0, delta: { content: "dunia" } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { choices: [], usage: { prompt_tokens: 11, completion_tokens: 9 } },
  ];
}

function responsesEvents() {
  const response = {
    id: "resp_1",
    object: "response",
    created_at: 1794802500,
    status: "completed",
    model: "dummy-responses-free",
    output: [
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "halo respons" }],
      },
    ],
    usage: { input_tokens: 21, output_tokens: 4, total_tokens: 25 },
  };
  return [
    {
      type: "response.created",
      sequence_number: 0,
      response: { ...response, status: "in_progress", output: [], usage: null },
    },
    {
      type: "response.output_text.delta",
      sequence_number: 1,
      delta: "halo respons",
    },
    {
      type: "response.completed",
      sequence_number: 2,
      response,
    },
  ];
}

function responsesSse() {
  return responsesEvents()
    .map(
      (event) =>
        `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
    )
    .join("");
}

const upstream = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/models") {
      if (upstreamState.modelsError) {
        return new Response(upstreamState.modelsError.body, {
          status: upstreamState.modelsError.status,
          headers: upstreamState.modelsError.headers,
        });
      }
      const base = String(upstream.url).replace(/\/$/, "");
      return Response.json({
        object: "list",
        data: [
          {
            id: "dummy-free",
            object: "model",
            created: 1,
            owned_by: "opencode",
            name: "Dummy Free",
            family: "dummy-free",
            description: "full model metadata must survive",
            capabilities: { tools: { supported: true }, reasoning: true },
            limit: { context: 128000, input: 64000, output: 1234 },
            cost: { text: { input: { price: 0 }, output: { price: 0 } } },
            api: {
              "chat-completions": {
                base_url: base,
                sdk: { aisdk: "@ai-sdk/openai-compatible" },
              },
            },
            recommended_api: "chat-completions",
          },
          {
            id: "dummy-responses-free",
            object: "model",
            created: 1,
            owned_by: "opencode",
            name: "Dummy Responses",
            limit: { context: 64000, output: 4321 },
            cost: { text: { input: { price: 0 }, output: { price: 0 } } },
            api: {
              responses: {
                base_url: "https://opencode.ai/inference/openai/v1",
                sdk: {
                  aisdk: "@ai-sdk/openai",
                  opencodeai: "@opencode/ai/providers/openai/responses",
                },
                capabilities: { tools: { updates: [], async: false } },
              },
            },
            recommended_api: "responses",
          },
          {
            id: "paid-model",
            object: "model",
            name: "Paid",
            cost: { text: { input: { price: 3 }, output: { price: 6 } } },
            limit: { output: 800 },
            api: { "chat-completions": { base_url: base } },
          },
          {
            id: "free-input-paid-output",
            object: "model",
            name: "Paid Output",
            cost: { text: { input: { price: 0 }, output: { price: 1 } } },
            limit: { output: 800 },
            api: { "chat-completions": { base_url: base } },
          },
          {
            id: "wrong-base-free",
            object: "model",
            name: "Wrong Base",
            cost: { text: { input: { price: 0 }, output: { price: 0 } } },
            limit: { output: 800 },
            api: { "chat-completions": { base_url: "https://example.com/v1" } },
          },
          {
            id: "systemone-free",
            object: "model",
            name: "SystemOne",
            cost: { text: { input: { price: 0 }, output: { price: 0 } } },
            limit: { output: 999 },
            api: { systemone: { base_url: `${base}/systemone/v1` } },
          },
        ],
      });
    }
    if (pathname === "/package.json") return Response.json({ version: VERSION });
    if (pathname === "/ip") {
      if (upstreamState.ipError) {
        return new Response(upstreamState.ipError.body, {
          status: upstreamState.ipError.status,
          headers: upstreamState.ipError.headers,
        });
      }
      return Response.json({
        ipAddress: "203.0.113.10",
        cityName: "Bandung",
        countryCode: "ID",
        asnOrganization: "AS64500 Example Net",
        extra: "must be omitted",
      });
    }
    if (pathname === "/chat/completions" || pathname === "/responses") {
      const body = await req.json();
      upstreamState.requests.push({
        path: pathname,
        headers: req.headers,
        body,
      });
      if (
        upstreamState.customError &&
        upstreamState.customError.path === pathname
      ) {
        return new Response(upstreamState.customError.body, {
          status: upstreamState.customError.status,
          headers: upstreamState.customError.headers,
        });
      }
      if (
        upstreamState.freeLimitLeft > 0 &&
        (!upstreamState.freeLimitPath ||
          upstreamState.freeLimitPath === pathname)
      ) {
        upstreamState.freeLimitLeft--;
        return new Response(freeLimitBody(), {
          status: 429,
          headers: {
            "content-type": "application/json",
            "retry-after": "3600",
          },
        });
      }
      if (body.stream !== true) {
        return new Response(freeLimitBody(), {
          status: 429,
          headers: { "content-type": "application/json" },
        });
      }
      if (pathname === "/chat/completions") {
        return new Response(
          sse(chatEvents(upstreamState.chatMode)) + "data: [DONE]\n\n",
          {
            status: 200,
            headers: {
              "content-type": "text/event-stream",
              "x-upstream": "chat",
            },
          },
        );
      }
      return new Response(responsesSse(), {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "x-upstream": "responses",
        },
      });
    }
    return new Response("not found", { status: 404 });
  },
});

process.env.ZEN_BASE = String(upstream.url).replace(/\/$/, "");
process.env.ZEN_VERSION_URL = new URL("/package.json", upstream.url).href;
process.env.ZEN_IP_URL = new URL("/ip", upstream.url).href;
process.env.ZENMODULE_API_KEY = `${KEY}, second-key`;

const api = await import("./zenmodule.ts");

const gateway = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req, srv) {
    return api.handler(req, srv);
  },
});

const url = (path: string) => new URL(path, gateway.url);

function request(
  path: string,
  body: unknown,
  options: { key?: string; headers?: Record<string, string> } = {},
) {
  return fetch(url(path), {
    method: "POST",
    headers: {
      authorization: `Bearer ${options.key ?? KEY}`,
      "content-type": "application/json",
      ...(options.headers ?? {}),
    },
    body: JSON.stringify(body),
  });
}

const chatBody = (extra: Record<string, any> = {}) => ({
  model: "dummy",
  messages: [{ role: "user", content: "halo" }],
  ...extra,
});

const responsesBody = (extra: Record<string, any> = {}) => ({
  model: "dummy-responses",
  input: "halo",
  ...extra,
});

type CapturedLog = { level: string; event: string; [key: string]: any };
const logs: CapturedLog[] = [];
const originalLogger = { ...api.logger };

beforeEach(() => {
  resetUpstream();
  api.sessions.clear();
  api.resetCatalogForTests();
  logs.length = 0;
  for (const level of ["info", "warn", "error"] as const) {
    api.logger[level] = (event: string, fields: Record<string, unknown> = {}) => {
      logs.push({ level, event, ...fields });
    };
  }
});

test("env helpers read overrides and fall back on empty or invalid values", () => {
  expect(api.envString("X", "fallback", {})).toBe("fallback");
  expect(api.envString("X", "fallback", { X: "   " })).toBe("fallback");
  expect(api.envString("X", "fallback", { X: " value " })).toBe("value");
  expect(api.envUrl("X", "https://a/v1/", {})).toBe("https://a/v1");
  expect(api.envUrl("X", "https://a/v1/", { X: "https://b/v1///" })).toBe(
    "https://b/v1",
  );
  expect(api.envInt("X", 10, 1, {})).toBe(10);
  expect(api.envInt("X", 10, 1, { X: "" })).toBe(10);
  expect(api.envInt("X", 10, 1, { X: "abc" })).toBe(10);
  expect(api.envInt("X", 10, 1, { X: "0" })).toBe(10);
  expect(api.envInt("X", 10, 1, { X: "25" })).toBe(25);
  expect(api.envInt("X", 10, 1, { X: "25.9" })).toBe(25);
  expect(api.envInt("X", 10, 0, { X: "0" })).toBe(0);
  expect(api.envRegex("X", /^a$/, { X: "[" }).test("a")).toBe(true);
  expect(api.envRegex("X", /^a$/, { X: "^b$" }).test("b")).toBe(true);
  expect(api.envRegex("X", /^a$/, { X: "" }).test("a")).toBe(true);
  expect(api.envBool("X", false, {})).toBe(false);
  expect(api.envBool("X", false, { X: "" })).toBe(false);
  expect(api.envBool("X", false, { X: "true" })).toBe(true);
  expect(api.envBool("X", false, { X: "1" })).toBe(true);
  expect(api.envBool("X", false, { X: "false" })).toBe(false);
  expect(api.envBool("X", false, { X: "nonsense" })).toBe(false);
});

test("ZENMODULE_BYPASS_API_KEY defaults to false and overrides at startup", () => {
  const read = (value?: string) => {
    const env: Record<string, string | undefined> = { ...process.env };
    if (value === undefined) delete env.ZENMODULE_BYPASS_API_KEY;
    else env.ZENMODULE_BYPASS_API_KEY = value;
    const proc = Bun.spawnSync(
      [
        "bun",
        "-e",
        'import { BYPASS_API_KEY } from "./zenmodule.ts"; console.log("RESULT=" + BYPASS_API_KEY);',
      ],
      { cwd: import.meta.dir, env, stdout: "pipe", stderr: "pipe" },
    );
    const line = proc.stdout
      .toString()
      .split("\n")
      .find((item) => item.startsWith("RESULT="));
    return line?.slice("RESULT=".length).trim() ?? "";
  };
  expect(read()).toBe("false");
  expect(read("true")).toBe("true");
  expect(read("1")).toBe("true");
  expect(read("nonsense")).toBe("false");
});

test("authenticate bypasses keys and shares one session key when enabled", () => {
  const plain = new Request("http://local/v1/models");
  const wrong = new Request("http://local/v1/models", {
    headers: { authorization: "Bearer wrong" },
  });
  expect(api.authenticate(plain, true)).toBe(api.authenticate(wrong, true));
  expect(api.authenticate(plain, true)).toBeTruthy();
  expect(api.authenticate(plain)).toBeUndefined();
  expect(api.authenticate(wrong)).toBeUndefined();
  expect(
    api.authenticate(
      new Request("http://local/v1/models", {
        headers: { authorization: `Bearer ${KEY}` },
      }),
    ),
  ).toBe(KEY);
});

test("sessionTime matches the ZenFree.js encoder", () => {
  const reference = (ms: number) => {
    const value = ~(BigInt(ms) * 0x1000n + 1n);
    return Array.from({ length: 6 }, (_, i) =>
      Number((value >> BigInt(40 - 8 * i)) & 0xffn)
        .toString(16)
        .padStart(2, "0"),
    ).join("");
  };
  for (const ms of [1794802500000, 0, 1, Date.now()]) {
    expect(api.sessionTime(ms)).toBe(reference(ms));
    expect(api.sessionTime(ms)).toHaveLength(12);
  }
});

test("newSession has the ses_ shape and is unique", () => {
  const ids = new Set<string>();
  for (let i = 0; i < 100; i++) {
    const id = api.newSession(Date.now());
    expect(id).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    ids.add(id);
  }
  expect(ids.size).toBe(100);
});

test("session is created lazily with the real creation timestamp and 2-4M threshold", () => {
  const before = Date.now();
  const session = api.readySession(KEY);
  const after = Date.now();
  expect(session.id).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  expect([api.sessionTime(before), api.sessionTime(after)]).toContain(
    session.id.slice(4, 16),
  );
  expect(session.createdAt).toBeGreaterThanOrEqual(before);
  expect(session.createdAt).toBeLessThanOrEqual(after);
  expect(session.tokens).toBe(0);
  expect(session.rotateAt).toBeGreaterThanOrEqual(2_000_000);
  expect(session.rotateAt).toBeLessThanOrEqual(4_000_000);
});

test("models require auth and include only free OpenAI-API models with full metadata", async () => {
  expect((await fetch(url("/v1/models"))).status).toBe(401);
  const res = await fetch(url("/v1/models"), {
    headers: { authorization: `Bearer ${KEY}` },
  });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.object).toBe("list");
  expect(body.data.map((m: any) => m.id)).toEqual([
    "dummy",
    "dummy-responses",
  ]);
  expect(body.data[0]).toMatchObject({
    id: "dummy",
    name: "Dummy",
    family: "dummy",
    description: "full model metadata must survive",
    capabilities: { tools: { supported: true }, reasoning: true },
    limit: { context: 128000, input: 64000, output: 1234 },
    cost: { text: { input: { price: 0 }, output: { price: 0 } } },
    recommended_api: "chat-completions",
  });
  expect(body.data[0].api["chat-completions"].sdk.aisdk).toBe(
    "@ai-sdk/openai-compatible",
  );
  expect(body.data[1].api.responses).toBeUndefined();
  expect(body.data[1].api["chat-completions"]).toEqual({
    base_url: "https://opencode.ai/inference/openai/v1",
    sdk: {
      aisdk: "@ai-sdk/openai-compatible",
      opencodeai: "@opencode/ai/providers/openai-compatible",
    },
    capabilities: { tools: { updates: [], async: false } },
  });
  expect(body.data[1].recommended_api).toBe("chat-completions");
  expect(body.data[1].id).toBe("dummy-responses");

  for (const path of ["/models", "/chat/completions", "/responses"]) {
    await expect(
      fetch(url(path), { method: path === "/models" ? "GET" : "POST" }),
    ).rejects.toThrow();
  }
  await expect(fetch(url("/v1/health"))).rejects.toThrow();

  const one = await fetch(url("/v1/models/dummy-responses"), {
    headers: { "x-api-key": KEY },
  });
  expect(one.status).toBe(200);
  const oneBody = await one.json();
  expect(oneBody.name).toBe("Dummy Responses");
  expect(oneBody.id).toBe("dummy-responses");
  expect(oneBody.api.responses).toBeUndefined();
  expect(oneBody.api["chat-completions"].base_url).toBe(
    "https://opencode.ai/inference/openai/v1",
  );
  expect(oneBody.recommended_api).toBe("chat-completions");
  expect(
    (
      await fetch(url("/v1/models/dummy-free"), {
        headers: { authorization: `Bearer ${KEY}` },
      })
    ).status,
  ).toBe(404);

  const missing = await fetch(url("/v1/models/paid-model"), {
    headers: { authorization: `Bearer ${KEY}` },
  });
  expect(missing.status).toBe(404);
  expect((await missing.json()).error.code).toBe("model_not_found");
});

test("models upstream errors pass through unchanged", async () => {
  upstreamState.modelsError = {
    status: 503,
    headers: { "content-type": "application/json", "x-upstream": "models-err" },
    body: '{"error":{"type":"UpstreamDown","message":"raw body"}}',
  };
  const res = await fetch(url("/v1/models"), {
    headers: { authorization: `Bearer ${KEY}` },
  });
  expect(res.status).toBe(503);
  expect(res.headers.get("x-upstream")).toBe("models-err");
  expect(await res.text()).toBe(
    '{"error":{"type":"UpstreamDown","message":"raw body"}}',
  );
});

test("health requires auth and returns only selected public IP fields", async () => {
  expect((await fetch(url("/health"))).status).toBe(401);
  const res = await fetch(url("/health"), {
    headers: { authorization: `Bearer ${KEY}` },
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(await res.json()).toEqual({
    status: "ok",
    ipAddress: "203.0.113.10",
    cityName: "Bandung",
    countryCode: "ID",
    asnOrganization: "AS64500 Example Net",
  });
});

test("health forwards IP lookup errors and logs them", async () => {
  upstreamState.ipError = {
    status: 503,
    headers: { "content-type": "application/json", "x-ip-error": "yes" },
    body: '{"error":"ip service down"}',
  };
  const res = await fetch(url("/health"), {
    headers: { authorization: `Bearer ${KEY}` },
  });
  expect(res.status).toBe(503);
  expect(res.headers.get("x-ip-error")).toBe("yes");
  expect(await res.text()).toBe('{"error":"ip service down"}');
  const failure = logs.find((entry) => entry.event === "ip_lookup_failed");
  expect(failure).toBeTruthy();
  expect(failure!.upstreamStatus).toBe(503);
  const completed = logs.find((entry) => entry.event === "request_completed");
  expect(completed!.status).toBe(503);
  expect(completed!.reason).toBe("ip_lookup_failed");
});

test("chat builds the CLI-shaped upstream request and streams SSE", async () => {
  const res = await request("/v1/chat/completions", chatBody({ stream: true }));
  expect(res.status).toBe(200);
  const text = await res.text();
  await Bun.sleep(10);

  expect(text).toContain(": open");
  expect(text).toContain('"content":"halo "');
  expect(text).toContain('"model":"dummy"');
  expect(text).not.toContain("dummy-free");
  expect(text).toContain("data: [DONE]");
  expect(upstreamState.requests).toHaveLength(1);
  const sent = upstreamState.requests[0];
  expect(sent.path).toBe("/chat/completions");
  expect(sent.body.model).toBe("dummy-free");
  expect(sent.headers.get("authorization")).toBe("Bearer public");
  expect(sent.headers.get("x-opencode-client")).toBe("cli");
  expect(sent.headers.get("user-agent")).toBe(
    `opencode/latest/${VERSION}/cli`,
  );
  const session = api.sessions.get(KEY)!;
  expect(sent.headers.get("x-opencode-session")).toBe(session.id);
  expect(sent.body.stream).toBe(true);
  expect(sent.body.stream_options).toEqual({ include_usage: true });
  expect(sent.body.messages[0].role).toBe("system");
  expect(sent.body.messages[0].content).toContain("<env>");
  expect(sent.body.messages[0].content).toContain("Working directory:");
  expect(sent.body.tools.some((t: any) => t.function?.name === "read")).toBe(
    true,
  );
  expect(sent.body.max_completion_tokens).toBe(1234);
  expect(session.tokens).toBe(20);
});

test("env and read tool are not duplicated, cwd is deferred, max_tokens is clamped", () => {
  const model = {
    id: "dummy-free",
    limit: { output: 1234 },
  };
  const body = api.buildChatBody(
    chatBody({
      messages: [
        {
          role: "system",
          content: "<env>\n  Working directory: /x\n</env>",
        },
        { role: "user", content: "halo" },
      ],
      tools: [{ type: "function", function: { name: "read" } }],
      max_tokens: 99999,
    }),
    model,
  );
  expect(body.messages).toHaveLength(2);
  expect(body.tools).toHaveLength(1);
  expect(body.max_completion_tokens).toBe(1234);
  expect(body.max_tokens).toBeUndefined();

  const cwd = api.withEnv([
    { role: "system", content: "repo\n<cwd>/work/app</cwd>" },
    { role: "user", content: "halo" },
  ]);
  expect(cwd[0].content).toBe(
    "<env>\n  Working directory: follow <cwd>\n</env>",
  );
  const plain = api.withEnv([{ role: "user", content: "halo" }]);
  expect(plain[0].content).toBe("<env>\n  Working directory: none\n</env>");

  const responses = api.buildResponsesBody(responsesBody(), {
    id: "dummy-responses",
    limit: { output: 4321 },
  });
  expect(responses.instructions).toContain("<env>");
  expect(responses.instructions).toContain("Working directory:");
  expect(responses.tools).toContainEqual(
    expect.objectContaining({ type: "function", name: "read" }),
  );
  expect(responses.max_output_tokens).toBe(4321);
  expect(responses.stream).toBe(true);
});

test("session is reused and rotated on token threshold and age", async () => {
  await (await request("/v1/chat/completions", chatBody())).text();
  const first = api.sessions.get(KEY)!;
  await (await request("/v1/chat/completions", chatBody())).text();
  expect(api.sessions.get(KEY)!.id).toBe(first.id);

  first.tokens = first.rotateAt;
  const beforeRotate = Date.now();
  await (await request("/v1/chat/completions", chatBody())).text();
  const rotated = api.sessions.get(KEY)!;
  expect(rotated.id).not.toBe(first.id);
  expect(rotated.createdAt).toBeGreaterThanOrEqual(beforeRotate);
  expect(rotated.tokens).toBe(20);

  rotated.createdAt = Date.now() - 35 * 60_000 - 1;
  const oldId = rotated.id;
  await (await request("/v1/chat/completions", chatBody())).text();
  expect(api.sessions.get(KEY)!.id).not.toBe(oldId);
});

test("FreeUsageLimitError warms rotated sessions before retrying", async () => {
  upstreamState.freeLimitLeft = 3;
  upstreamState.freeLimitPath = "/chat/completions";
  const res = await request("/v1/chat/completions", chatBody({ stream: true }));
  expect(res.status).toBe(200);
  const text = await res.text();
  await Bun.sleep(10);
  expect(text).toContain('"content":"halo "');
  expect(text).toContain('"content":"dunia"');

  expect(upstreamState.requests).toHaveLength(5);
  const ids = upstreamState.requests.map((r) =>
    r.headers.get("x-opencode-session"),
  );
  expect(ids[0]).not.toBe(ids[1]);
  expect(ids[1]).toBe(ids[2]);
  expect(ids[2]).not.toBe(ids[3]);
  expect(ids[3]).toBe(ids[4]);
  expect(new Set(ids).size).toBe(3);
  for (const id of ids) {
    expect(id).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  }
  expect(api.sessions.get(KEY)!.id).toBe(ids[4]);
  expect(api.sessions.get(KEY)!.tokens).toBe(20);

  for (const warmup of [upstreamState.requests[1], upstreamState.requests[3]]) {
    expect(warmup.body.messages).toHaveLength(2);
    expect(warmup.body.messages[1]).toEqual({ role: "user", content: "hi" });
    expect(warmup.body.max_completion_tokens).toBe(8);
    expect(warmup.body.stream).toBe(true);
  }
  expect(
    logs.filter((entry) => entry.event === "session_warmup"),
  ).toHaveLength(2);
});

test("persistent FreeUsageLimitError forwards the final upstream error unchanged", async () => {
  upstreamState.freeLimitLeft = 99;
  upstreamState.freeLimitPath = "/chat/completions";
  const res = await request("/v1/chat/completions", chatBody({ stream: false }));
  expect(res.status).toBe(429);
  expect(res.headers.get("content-type")).toContain("application/json");
  expect(res.headers.get("retry-after")).toBe("3600");
  expect(await res.text()).toBe(freeLimitBody());
  expect(upstreamState.requests).toHaveLength(5);
  const ids = upstreamState.requests.map((r) =>
    r.headers.get("x-opencode-session"),
  );
  expect(new Set(ids).size).toBe(3);
  expect(api.sessions.get(KEY)!.id).toBe(ids[4]);
  expect(
    logs.filter((entry) => entry.event === "session_warmup"),
  ).toHaveLength(2);
});

test("non-FreeUsageLimit upstream errors pass through once without rotating", async () => {
  const raw = '{"error":{"type":"AuthError","message":"Missing API key."}}';
  upstreamState.customError = {
    path: "/chat/completions",
    status: 401,
    headers: {
      "content-type": "application/json",
      "x-custom": "keep-me",
      "retry-after": "7",
    },
    body: raw,
  };
  const sessionBefore = api.readySession(KEY);
  const res = await request("/v1/chat/completions", chatBody());
  expect(res.status).toBe(401);
  expect(res.headers.get("x-custom")).toBe("keep-me");
  expect(res.headers.get("retry-after")).toBe("7");
  expect(await res.text()).toBe(raw);
  expect(upstreamState.requests).toHaveLength(1);
  expect(api.sessions.get(KEY)!.id).toBe(sessionBefore.id);
});

test("non-streaming chat is aggregated from upstream SSE including tool calls", async () => {
  let res = await request("/v1/chat/completions", chatBody({ stream: false }));
  expect(res.status).toBe(200);
  let body = await res.json();
  expect(body.object).toBe("chat.completion");
  expect(body.model).toBe("dummy");
  expect(body.choices[0].message.content).toBe("halo dunia");
  expect(body.choices[0].finish_reason).toBe("stop");
  expect(body.usage).toEqual({ prompt_tokens: 11, completion_tokens: 9 });
  expect(upstreamState.requests[0].body.stream).toBe(true);

  api.sessions.clear();
  upstreamState.chatMode = "tools";
  res = await request("/v1/chat/completions", chatBody({ stream: false }));
  body = await res.json();
  expect(body.choices[0].finish_reason).toBe("tool_calls");
  expect(body.choices[0].message.content).toBeNull();
  expect(body.choices[0].message.tool_calls[0].function.name).toBe("read");
  expect(body.choices[0].message.tool_calls[0].function.arguments).toBe(
    '{"path":"a.txt"}',
  );
});

test("responses streaming injects env and read tool, streams SSE, tracks usage", async () => {
  const res = await request("/v1/responses", responsesBody({ stream: true }));
  expect(res.status).toBe(200);
  const text = await res.text();
  await Bun.sleep(10);
  expect(text).toContain(": open");
  expect(text).toContain("response.output_text.delta");
  expect(text).toContain("response.completed");
  expect(text).toContain('"model":"dummy-responses"');
  expect(text).not.toContain("dummy-responses-free");

  expect(upstreamState.requests).toHaveLength(1);
  const sent = upstreamState.requests[0];
  expect(sent.path).toBe("/responses");
  expect(sent.body.model).toBe("dummy-responses-free");
  expect(sent.body.stream).toBe(true);
  expect(sent.body.instructions).toContain("<env>");
  expect(sent.body.instructions).toContain("Working directory:");
  expect(sent.body.tools).toContainEqual(
    expect.objectContaining({ type: "function", name: "read" }),
  );
  expect(sent.body.max_output_tokens).toBe(4321);
  expect(sent.headers.get("x-opencode-session")).toBe(
    api.sessions.get(KEY)!.id,
  );
  expect(api.sessions.get(KEY)!.tokens).toBe(25);
});

test("non-streaming responses return the completed response object", async () => {
  const res = await request("/v1/responses", responsesBody({ stream: false }));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body).toMatchObject({
    id: "resp_1",
    object: "response",
    status: "completed",
    model: "dummy-responses",
  });
  expect(body.output[0].content[0].text).toBe("halo respons");
  expect(body.usage).toEqual({
    input_tokens: 21,
    output_tokens: 4,
    total_tokens: 25,
  });
  expect(upstreamState.requests[0].body.stream).toBe(true);
  expect(api.sessions.get(KEY)!.tokens).toBe(25);
});

test("responses warms the rotated session on FreeUsageLimitError", async () => {
  upstreamState.freeLimitLeft = 1;
  upstreamState.freeLimitPath = "/responses";
  const res = await request("/v1/responses", responsesBody({ stream: false }));
  expect(res.status).toBe(200);
  await res.json();
  expect(upstreamState.requests).toHaveLength(3);
  const ids = upstreamState.requests.map((r) =>
    r.headers.get("x-opencode-session"),
  );
  expect(ids[0]).not.toBe(ids[1]);
  expect(ids[1]).toBe(ids[2]);
  expect(api.sessions.get(KEY)!.id).toBe(ids[2]);

  const warmup = upstreamState.requests[1];
  expect(warmup.path).toBe("/responses");
  expect(warmup.body.input).toEqual([
    { role: "user", content: [{ type: "input_text", text: "hi" }] },
  ]);
  expect(warmup.body.max_output_tokens).toBe(16);
  expect(warmup.body.stream).toBe(true);
});

test("chat to responses-only model converts request and streams chat chunks", async () => {
  const res = await request("/v1/chat/completions", {
    model: "dummy-responses",
    stream: true,
    max_tokens: 99999,
    messages: [
      { role: "system", content: "Be brief." },
      { role: "user", content: "halo" },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "lookup",
          description: "Lookup",
          parameters: { type: "object", properties: {} },
          strict: true,
        },
      },
    ],
    tool_choice: { type: "function", function: { name: "lookup" } },
    parallel_tool_calls: false,
    temperature: 0.2,
    response_format: { type: "json_object" },
    reasoning_effort: "low",
  });
  expect(res.status).toBe(200);
  const text = await res.text();
  await Bun.sleep(10);

  expect(text).toContain(": open");
  expect(text).toContain('"object":"chat.completion.chunk"');
  expect(text).toContain('"content":"halo respons"');
  expect(text).toContain('"model":"dummy-responses"');
  expect(text).not.toContain("dummy-responses-free");
  expect(text).toContain('"finish_reason":"stop"');
  expect(text).toContain('"prompt_tokens":21');
  expect(text).toContain('"completion_tokens":4');
  expect(text).toContain('"total_tokens":25');
  expect(text).toContain("data: [DONE]");

  expect(upstreamState.requests).toHaveLength(1);
  const sent = upstreamState.requests[0];
  expect(sent.path).toBe("/responses");
  expect(sent.body.model).toBe("dummy-responses-free");
  expect(sent.body.instructions).toContain("<env>");
  expect(sent.body.instructions).toContain("Be brief.");
  expect(sent.body.input).toEqual([
    { role: "user", content: [{ type: "input_text", text: "halo" }] },
  ]);
  expect(sent.body.tools).toContainEqual({
    type: "function",
    name: "lookup",
    description: "Lookup",
    parameters: { type: "object", properties: {} },
    strict: true,
  });
  expect(sent.body.tools).toContainEqual(
    expect.objectContaining({ type: "function", name: "read" }),
  );
  expect(sent.body.tool_choice).toEqual({ type: "function", name: "lookup" });
  expect(sent.body.parallel_tool_calls).toBe(false);
  expect(sent.body.temperature).toBe(0.2);
  expect(sent.body.text).toEqual({ format: { type: "json_object" } });
  expect(sent.body.reasoning).toEqual({ effort: "low" });
  expect(sent.body.max_output_tokens).toBe(4321);
  expect(sent.body.stream).toBe(true);
  expect(api.sessions.get(KEY)!.tokens).toBe(25);
});

test("non-streaming chat to responses-only model aggregates converted response", async () => {
  const res = await request("/v1/chat/completions", {
    model: "dummy-responses",
    stream: false,
    messages: [{ role: "user", content: "halo" }],
  });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.object).toBe("chat.completion");
  expect(body.id).toBe("resp_1");
  expect(body.model).toBe("dummy-responses");
  expect(body.choices[0].message.content).toBe("halo respons");
  expect(body.choices[0].finish_reason).toBe("stop");
  expect(body.usage).toMatchObject({
    prompt_tokens: 21,
    completion_tokens: 4,
    total_tokens: 25,
  });
  expect(upstreamState.requests[0].path).toBe("/responses");
});

test("chat to responses-only model warms rotated session on FreeUsageLimitError", async () => {
  upstreamState.freeLimitLeft = 1;
  upstreamState.freeLimitPath = "/responses";
  const res = await request("/v1/chat/completions", {
    model: "dummy-responses",
    messages: [{ role: "user", content: "halo" }],
  });
  expect(res.status).toBe(200);
  await res.json();
  expect(upstreamState.requests).toHaveLength(3);
  expect(upstreamState.requests.every((r) => r.path === "/responses")).toBe(
    true,
  );
  const ids = upstreamState.requests.map((r) =>
    r.headers.get("x-opencode-session"),
  );
  expect(ids[0]).not.toBe(ids[1]);
  expect(ids[1]).toBe(ids[2]);
  expect(api.sessions.get(KEY)!.id).toBe(ids[2]);
  expect(api.sessions.get(KEY)!.tokens).toBe(25);
});

test("chat-responses converter maps tools, reasoning, and incomplete finish", () => {
  const converted = chatToResponsesBody({
    messages: [
      { role: "developer", content: "dev" },
      {
        role: "user",
        content: [
          { type: "text", text: "hi" },
          { type: "image_url", image_url: { url: "https://img", detail: "low" } },
        ],
      },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "lookup", arguments: '{"q":"x"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "ok" },
    ],
    reasoning_effort: "high",
  });
  expect(converted.instructions).toBe("dev");
  expect(converted.input).toEqual([
    {
      role: "user",
      content: [
        { type: "input_text", text: "hi" },
        { type: "input_image", image_url: "https://img", detail: "low" },
      ],
    },
    {
      type: "function_call",
      call_id: "call_1",
      name: "lookup",
      arguments: '{"q":"x"}',
    },
    { type: "function_call_output", call_id: "call_1", output: "ok" },
  ]);
  expect(converted.reasoning).toEqual({ effort: "high" });

  const conv = new ResponseToChatStreamConverter("muse");
  const chunks: any[] = [];
  const feed = (event: any) => chunks.push(...conv.convertEvent(event));
  feed({ type: "response.created", response: { id: "resp_x", created_at: 100 } });
  feed({ type: "response.reasoning_summary_text.delta", delta: "think" });
  feed({
    type: "response.output_item.added",
    output_index: 1,
    item: {
      type: "function_call",
      id: "fc_1",
      call_id: "call_1",
      name: "lookup",
      arguments: "",
    },
  });
  feed({
    type: "response.function_call_arguments.delta",
    item_id: "fc_1",
    delta: '{"q":',
  });
  feed({
    type: "response.function_call_arguments.delta",
    item_id: "fc_1",
    delta: '"x"}',
  });
  feed({
    type: "response.completed",
    response: {
      id: "resp_x",
      created_at: 100,
      status: "completed",
      output: [],
      usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
    },
  });
  expect(JSON.stringify(chunks)).toContain('"reasoning_content":"think"');
  expect(
    chunks.some((c) => c.choices[0]?.delta?.tool_calls?.[0]?.id === "call_1"),
  ).toBe(true);
  expect(
    chunks
      .flatMap((c) => c.choices[0]?.delta?.tool_calls ?? [])
      .map((call: any) => call.function?.arguments ?? "")
      .join(""),
  ).toBe('{"q":"x"}');
  expect(chunks.some((c) => c.choices[0]?.finish_reason === "tool_calls")).toBe(
    true,
  );
  expect(chunks.at(-1).usage).toEqual({
    prompt_tokens: 2,
    completion_tokens: 3,
    total_tokens: 5,
  });

  const incomplete = new ResponseToChatStreamConverter("muse").convertEvent({
    type: "response.incomplete",
    response: {
      id: "r2",
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output: [],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    },
  });
  expect(
    incomplete.some((c) => c.choices[0]?.finish_reason === "length"),
  ).toBe(true);
});

test("the official OpenAI SDK streams both endpoints", async () => {
  const client = new OpenAI({
    apiKey: KEY,
    baseURL: new URL("/v1", gateway.url).href,
    maxRetries: 0,
  });

  const chat = await client.chat.completions.create({
    model: "dummy",
    stream: true,
    messages: [{ role: "user", content: "halo" }],
  });
  let content = "";
  for await (const chunk of chat) {
    content += chunk.choices[0]?.delta?.content ?? "";
  }
  expect(content).toBe("halo dunia");

  const stream = await client.responses.create({
    model: "dummy-responses",
    stream: true,
    input: "halo",
  });
  let completed: any;
  for await (const event of stream as any) {
    if (event.type === "response.completed") completed = event.response;
  }
  expect(completed.output[0].content[0].text).toBe("halo respons");
  expect(api.sessions.get(KEY)!.tokens).toBe(45);
});

test("root returns media/default.txt text and favicon is dropped", async () => {
  const root = await fetch(url("/"));
  expect(root.status).toBe(200);
  expect(root.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  const text = await root.text();
  expect(text).toContain("¶¶¶¶");
  expect(text.length).toBeGreaterThan(100);

  for (const path of ["/favicon.ico", "/favicon.svg"]) {
    await expect(fetch(url(path))).rejects.toThrow();
  }
});

test("bad key, bad JSON, missing fields, and unknown routes are rejected locally", async () => {
  expect((await request("/v1/chat/completions", chatBody(), { key: "wrong" })).status).toBe(401);
  const badJson = await fetch(url("/v1/chat/completions"), {
    method: "POST",
    headers: {
      authorization: `Bearer ${KEY}`,
      "content-type": "application/json",
    },
    body: "{",
  });
  expect(badJson.status).toBe(400);
  expect((await request("/v1/chat/completions", { messages: [] })).status).toBe(400);
  expect((await request("/v1/chat/completions", { model: "dummy" })).status).toBe(400);
  expect((await request("/v1/chat/completions", chatBody({ model: "nope" }))).status).toBe(404);
  expect((await request("/v1/responses", { model: "nope" })).status).toBe(404);
  expect(upstreamState.requests).toHaveLength(0);
  await expect(fetch(url("/v1/nope"))).rejects.toThrow();
  await expect(
    fetch(url("/unknown"), { method: "POST", body: "x" }),
  ).rejects.toThrow();
});

test("logs request and stream lifecycle without exposing secrets or prompts", async () => {
  const res = await request("/v1/chat/completions", chatBody({ stream: true }));
  expect(res.status).toBe(200);
  await res.text();
  await Bun.sleep(20);

  const completed = logs.find((entry) => entry.event === "request_completed");
  expect(completed).toBeTruthy();
  expect(completed!.level).toBe("info");
  expect(completed!.path).toBe("/v1/chat/completions");
  expect(completed!.status).toBe(200);
  expect(completed!.model).toBe("dummy");
  expect(completed!.stream).toBe(true);
  expect(completed!.apiKey).toBe(api.maskKey(KEY));
  expect(completed!.attempts).toBe(1);
  expect(completed!.requestId).toMatch(/^[0-9a-f]{8}$/);
  expect(typeof completed!.durationMs).toBe("number");

  const finished = logs.find((entry) => entry.event === "stream_finished");
  expect(finished).toBeTruthy();
  expect(finished!.requestId).toBe(completed!.requestId);
  expect(finished!.outcome).toBe("completed");
  expect(finished!.bytes).toBeGreaterThan(0);
  expect(finished!.chunks).toBeGreaterThan(0);
  expect(finished!.heartbeats).toBe(0);
  expect(finished!.totalTokens).toBe(20);
  expect(finished!.sessionTokens).toBe(20);

  const serialized = JSON.stringify(logs);
  expect(serialized).not.toContain(KEY);
  expect(serialized).not.toContain("halo");
});

test("logs retries, session rotation, upstream errors, and rejected requests", async () => {
  upstreamState.freeLimitLeft = 99;
  upstreamState.freeLimitPath = "/chat/completions";
  const res = await request("/v1/chat/completions", chatBody({ stream: false }));
  expect(res.status).toBe(429);
  await res.text();

  const completed = logs.find((entry) => entry.event === "request_completed");
  expect(completed).toBeTruthy();
  expect(completed!.level).toBe("warn");
  expect(completed!.status).toBe(429);
  expect(completed!.reason).toBe("free_usage_limit");
  expect(completed!.attempts).toBe(3);
  expect(completed!.stream).toBe(false);
  const requestId = completed!.requestId;

  const retries = logs.filter((entry) => entry.event === "upstream_retry");
  expect(retries.map((entry) => entry.attempt)).toEqual([1, 2]);
  expect(retries.every((entry) => entry.requestId === requestId)).toBe(true);
  expect(retries.every((entry) => entry.maxAttempts === 3)).toBe(true);

  const rotations = logs.filter((entry) => entry.event === "session_rotated");
  expect(rotations).toHaveLength(2);
  expect(rotations.map((entry) => entry.reason)).toEqual([
    "free_usage_limit",
    "free_usage_limit",
  ]);
  expect(rotations.every((entry) => entry.requestId === requestId)).toBe(true);

  const upstreamError = logs.find((entry) => entry.event === "upstream_error");
  expect(upstreamError).toBeTruthy();
  expect(upstreamError!.level).toBe("warn");
  expect(upstreamError!.requestId).toBe(requestId);
  expect(upstreamError!.attempt).toBe(3);
  expect(upstreamError!.errorType).toBe("FreeUsageLimitError");
  expect(upstreamError!.upstreamStatus).toBe(429);
  expect(upstreamError!.bodyPreview).toContain("FreeUsageLimitError");

  logs.length = 0;
  const denied = await request("/v1/chat/completions", chatBody(), {
    key: "wrong",
  });
  expect(denied.status).toBe(401);
  await denied.text();
  const rejected = logs.find((entry) => entry.event === "request_completed");
  expect(rejected).toBeTruthy();
  expect(rejected!.level).toBe("warn");
  expect(rejected!.status).toBe(401);
  expect(rejected!.reason).toBe("invalid_api_key");
  expect(rejected!.apiKey).toBeUndefined();
});

afterAll(() => {
  Object.assign(api.logger, originalLogger);
  gateway.stop(true);
  upstream.stop(true);
});
