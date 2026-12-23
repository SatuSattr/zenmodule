<div align="center">
  <img src="media/favicon.svg" width="64" height="50" alt="ZenModule logo">
  <h1>ZenModule</h1>
  <p>Self-contained OpenAI-compatible API server for routing OpenCode Zen free models.</p>
  <p>OpenCode Zen's free tier needs no API key and meters usage by IP address.<br>
  Deploying on Vercel sends requests from hundreds of IPs across 20+ global regions.</p>
</div>

## Quick Start (Vercel)

1. Star this repo.
2. Log in to or sign up for [Vercel](https://vercel.com/login).
3. Drag and drop this project's [ZIP file](https://github.com/SatuSattr/zenmodule/archive/refs/heads/main.zip) into Vercel.
4. Rename the project if desired, then click **Deploy**.
5. After deployment, open the project in Vercel.
6. Go to **Environment Variables** in the sidebar and add:
    - Key: `ZENMODULE_API_KEY`
    - Value: `your-secret-key`
7. Click **Save**, then **Redeploy**.

## How to Use

<details>
<summary>Opencode</summary>

Copy paste the prompt below for you AI Agent to automatically set it up for you.

```markdown
You are an AI coding agent with the goal of configuring a custom OpenAI-compatible provider named ZenModule (provider ID: zenmodule) in OpenCode. ZenModule is a self-hosted, OpenAI-compatible API server already reachable from this machine that primarily serves /v1/chat/completions. Do not rely on general knowledge or pre-existing catalog defaults about OpenCode configuration or zenmodule; ground everything in the official docs and live metadata you fetch. Do not hardcode API keys or secrets into config files; use environment variable or file substitution if authentication is required. First, stop and ask the user for the ZenModule api_url (confirming whether /v1 is already included). Once provided, verify reachability by sending a request to <api_url>/models (normalizing /v1/models without duplicating /v1) with no API key: treat HTTP 200 with a JSON model list as valid (or 401/403 only if you explicitly confirm auth is required), and do not treat 404, 5xx, DNS failures, or connection errors as valid; if unreachable or malformed, report the exact error and ask the user to confirm before proceeding. Next, fetch and read in full the model catalog from [https://opencode-zen-free-models.vercel.app/v1/models](https://opencode-zen-free-models.vercel.app/v1/models) and the OpenCode documentation from [https://opencode.ai/docs/config.md](https://opencode.ai/docs/config.md), [https://opencode.ai/docs/models.md](https://opencode.ai/docs/models.md), [https://opencode.ai/docs/providers.md](https://opencode.ai/docs/providers.md), and [https://opencode.ai/docs/cli/commands.md](https://opencode.ai/docs/cli/commands.md). Using the current schema from those docs, locate the target opencode.jsonc (project root or ~/.config/opencode/opencode.jsonc, confirming with the user if ambiguous), register the provider with display name ZenModule and ID zenmodule wired to the OpenAI-compatible runtime settings for /v1/chat/completions, and populate the models from the fetched /v1/models response with full metadata including limit, cost, capabilities, tools, input and output modalities, reasoning, effort, and any other supported schema fields (explicitly noting any fields from /v1/models that have no OpenCode schema equivalent). Validate JSONC syntax before saving. Finally, restart or reload the OpenCode service/process if applicable (or note if it runs statelessly per invocation), run opencode run -m zenmodule/big-pickle "hello world", and report the exact output, any warnings, and a brief summary of changes made.
```

</details>

<details>
<summary>Codex</summary>

There's no guide for this yet, you can wait or contribute.

</details>

<details>
<summary>9Router</summary>

There's no guide for this yet, you can wait or contribute.

</details>

<details>

## Deploy with Docker

Deploy locally on your VPS using Docker but without IPs advantages from Vercel.

```sh
cp .env.example .env          # set ZENMODULE_API_KEY
docker compose up -d --build
curl http://127.0.0.1:8788/v1/models -H "Authorization: Bearer change-me"
```

`docker-compose.yml` publishes port `8788`, forces `HOST=0.0.0.0` inside the
container, passes `.env` through when it exists, and restarts unless stopped.
`docker compose logs -f` shows the JSON log lines.

## Reference

Details for developers and AI agents: endpoint shapes, every environment
variable, runtime behavior, logs, limits, and local development.

<details>
<summary>Endpoints</summary>

All endpoints require auth via `Authorization: Bearer <key>` or `x-api-key: <key>`,
except that all endpoints are public when `ZENMODULE_BYPASS_API_KEY=true`.

- `GET /v1/models` — free models with full upstream metadata
- `GET /v1/models/:id` — one model object
- `POST /v1/chat/completions`
- `POST /v1/responses`
- `GET /` — public plain-text art from `media/default.txt`
- `GET /health` — server health plus public IP details
  (`ipAddress`, `cityName`, `countryCode`, `asnOrganization`)

Both streaming (`stream: true`) and non-streaming requests work. Upstream is
always called with `stream: true` because upstream rejects non-stream requests;
zenmodule aggregates SSE for clients that omit or disable streaming.

</details>

<details>
<summary>Environment</summary>

Every setting has a default; empty or invalid values fall back to it.

| Variable                   | Default                                                    | Description                                                                                |
| -------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `ZENMODULE_API_KEY`        | — (required)                                               | Client key(s), comma-separated for multiple keys. `ZEN_API_KEY` is accepted as a fallback. |
| `ZENMODULE_BYPASS_API_KEY` | `false`                                                    | Set `true` to ignore API keys and allow all requests without auth.                         |
| `ZEN_BASE`                 | `https://opencode.ai/inference/openai/v1`                  | Upstream OpenAI-compatible base URL.                                                       |
| `ZEN_VERSION_URL`          | OpenCode `dev` `package.json`                              | URL for the version used in the CLI user-agent.                                            |
| `ZEN_FALLBACK_VERSION`     | `2.3.0`                                                    | User-agent version used if the version fetch fails.                                        |
| `ZEN_VERSION_TIMEOUT_MS`   | `3000`                                                     | Version fetch timeout.                                                                     |
| `ZEN_VERSION_CACHE_MS`     | `600000`                                                   | Version cache lifetime.                                                                    |
| `ZEN_VERSION_RETRY_MS`     | `30000`                                                    | Version fetch retry cooldown after failure.                                                |
| `ZEN_SEMVER_PATTERN`       | `^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$` | Regex used to validate the fetched version.                                                |
| `ZEN_MODELS_TTL_MS`        | `300000`                                                   | Model catalog cache lifetime.                                                              |
| `ZEN_MODELS_TIMEOUT_MS`    | `10000`                                                    | Model catalog fetch timeout.                                                               |
| `ZEN_SESSION_MAX_AGE_MS`   | `2100000`                                                  | Session rotation age (35 minutes).                                                         |
| `ZEN_ROTATE_MIN_TOKENS`    | `2000000`                                                  | Minimum combined token rotation threshold.                                                 |
| `ZEN_ROTATE_MAX_TOKENS`    | `4000000`                                                  | Maximum combined token rotation threshold.                                                 |
| `ZEN_FREE_LIMIT_RETRIES`   | `2`                                                        | `FreeUsageLimitError` rotations / retries.                                                 |
| `ZEN_WARMUP_TIMEOUT_MS`    | `20000`                                                    | Timeout for the silent session warm-up request.                                            |
| `ZEN_HEARTBEAT_MS`         | `10000`                                                    | SSE heartbeat interval.                                                                    |
| `ZEN_DEFAULT_OUTPUT_CAP`   | `32000`                                                    | Fallback output token cap if a model lacks `limit.output`.                                 |
| `ZEN_OFFICIAL_BASE`        | `https://opencode.ai/inference/openai/v1`                  | Canonical OpenAI base URL accepted by the free-model filter.                               |
| `ZEN_IP_URL`               | `https://free.freeipapi.com/api/v1/json`                   | Public IP lookup URL used by `/health`.                                                    |
| `ZEN_IP_TIMEOUT_MS`        | `5000`                                                     | Public IP lookup timeout.                                                                  |
| `PORT` / `HOST`            | `8788` / `127.0.0.1`                                       | Local server and Docker only. Ignored on Vercel.                                           |

All settings are read at module startup. With bypass disabled and no API keys
configured, every request returns `401`. When `ZENMODULE_BYPASS_API_KEY=true`,
auth headers are ignored and all requests share one in-memory session.

</details>

<details>
<summary>Behavior</summary>

- **Models:** fetched from upstream, cached for 5 minutes, and filtered to models
  with zero text input/output cost and a `chat-completions` or `responses` API
  whose base URL matches the configured/OpenAI base URL. `systemone` models are
  excluded. Exposed model IDs drop a trailing `-free` (for example
  `deepseek-v4.1-flash-free` becomes `deepseek-v4.1-flash`); clients must use
  the masked ID, and zenmodule maps it back to the upstream ID in requests and
  responses. Responses-only models are exposed with their `api.responses`
  entry rewritten as `api["chat-completions"]` (SDK set to
  `@ai-sdk/openai-compatible` / `@opencode/ai/providers/openai-compatible` and
  `recommended_api: "chat-completions"`). Every other field of the upstream
  model objects is preserved.
- **Upstream requests:** shaped through `openai.buildRequest` with `maxRetries: 0`,
  CLI user-agent, `x-opencode-client: cli`, `x-opencode-session`, injected
  `<env>` / `Working directory` prompt, and a `read` tool. Client token limits are
  capped to `model.limit.output` (default `32000`). Chat completions requests for
  responses-only models are translated to Responses API requests and their
  streaming or aggregated responses are converted back to chat-completion chunks
  / objects; chat-native models are forwarded directly.
- **Sessions:** one in-memory session per API key. The ID embeds the real
  `Date.now()` creation time using the OpenCode `ses_` encoding. A session is
  rotated when its combined input+output tokens reach a random threshold in
  `2,000,000..4,000,000`, when its age exceeds 35 minutes, or after upstream
  returns `FreeUsageLimitError`. On that error zenmodule rotates, silently sends
  a tiny warm-up request on the new session, then retries the real request. It
  rotates at most twice (3 real attempts total), then forwards the final
  upstream error unchanged. The warm-up request and its response are never
  exposed to the client.
- **Errors:** upstream non-2xx responses (including models errors) are passed
  through with status, headers, and raw body intact. Internal proxy errors use
  OpenAI-style JSON errors. Unknown paths and unsupported methods are dropped
  without an HTTP response (Bun resets the connection; clients see a network
  error), and are not logged.
- **Health:** `GET /health` calls `ZEN_IP_URL` and returns
  `status: "ok"` with only `ipAddress`, `cityName`, `countryCode`, and
  `asnOrganization`.
  It uses the same API key gate as the other endpoints and is public only when
  `ZENMODULE_BYPASS_API_KEY=true`. IP lookup errors are forwarded raw when
  upstream returns non-2xx, or returned as `502` JSON for network/invalid
  payloads.
- **No database:** state is process memory only. On Vercel, each warm function
  instance has its own sessions; multiple instances do not share session IDs.

</details>

<details>
<summary>Logging</summary>

Logs are structured JSON lines with `ts`, `level`, English `event`, and
contextual fields. `info` goes to stdout; `warn` and `error` go to stderr.
Request-scoped events share a short `requestId`. API keys are masked, prompts and
request bodies are never logged, and error body previews are truncated to 300
characters.

| Event                     | Level           | When                                                         | Useful fields                                                                                                     |
| ------------------------- | --------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `config_loaded`           | info/warn       | Module startup; warns when auth is unconfigured              | `upstreamBase`, `authMode`, `apiKeyCount`, `heartbeatMs`, `freeLimitRetries`                                      |
| `server_started`          | info            | Local `server.ts` starts listening                           | `url`, `runtime`, `bunVersion`                                                                                    |
| `version_fetch_failed`    | warn            | Version fetch failed and fallback was used                   | `versionUrl`, `reason`, `fallbackVersion`, `retryAfterMs`                                                         |
| `catalog_loaded`          | info            | Model catalog fetched/refreshed                              | `requestId`, `upstreamModels`, `freeModels`, `durationMs`, `cacheTtlMs`                                           |
| `catalog_fetch_failed`    | warn/error      | Model fetch failed (upstream status or network/parse)        | `upstreamStatus`, `bodyPreview` or `reason`, `durationMs`                                                         |
| `session_created`         | info            | First session for a key                                      | `requestId`, `apiKey`, `sessionId`, `rotateAtTokens`                                                              |
| `session_rotated`         | info            | Session rotated for age, tokens, or free limit               | `reason`, `previousSessionId`, `sessionId`, `ageMs`, `previousTokens`                                             |
| `upstream_retry`          | warn            | `FreeUsageLimitError` triggered a retry                      | `attempt`, `maxAttempts`, `upstreamStatus`, `sessionId`, `durationMs`                                             |
| `session_warmup`          | info/warn       | Silent warm-up on a rotated session succeeded/failed         | `endpoint`, `sessionId`, `upstreamStatus` or `reason`, `durationMs`                                               |
| `upstream_unreachable`    | error           | Network/transport failure reaching upstream                  | `endpoint`, `attempt`, `reason`, `durationMs`                                                                     |
| `upstream_error`          | warn/error      | Non-2xx upstream response forwarded                          | `upstreamStatus`, `attempt`, `maxAttempts`, `bodyPreview`, `errorType`                                            |
| `upstream_stream_invalid` | error           | Responses stream ended without a final response              | `requestId`, `endpoint`, `bodyPreview`                                                                            |
| `ip_lookup_failed`        | warn/error      | `/health` public IP lookup failed                            | `requestId`, `endpoint`, `reason` or `bodyPreview`, `durationMs`                                                  |
| `handler_exception`       | error           | Unexpected local exception                                   | `requestId`, `method`, `path`, `error`, `stack`                                                                   |
| `stream_finished`         | info/warn       | Streaming response ended, canceled, or broke                 | `requestId`, `outcome`, `durationMs`, `bytes`, `chunks`, `heartbeats`, usage/session fields                       |
| `request_completed`       | info/warn/error | Every matched request; for streaming, once headers are ready | `requestId`, `method`, `path`, `status`, `durationMs`, `apiKey`, `model`, `stream`, `attempts`, usage or `reason` |

A normal non-stream request emits one `request_completed` line; a full stream
emits `request_completed` plus `stream_finished`. There are no per-token,
per-heartbeat, or request-body logs. `stream_finished.outcome` is `completed`,
`canceled`, `client_closed`, `upstream_error`, or `empty_body`.

</details>

<details>
<summary>Streaming and Vercel Hobby limits</summary>

Vercel Hobby caps every function invocation at **300 seconds**. Streaming does
not extend this cap, and extended max duration (up to 30 minutes) is not
available on Hobby. zenmodule configures `maxDuration: 300` in `vercel.json` and:

- returns SSE headers with an immediate `: open` comment;
- sends `: ping` heartbeat comments only between complete SSE events, so idle
  HTTP/1.1 connections and proxies do not close stalled streams;
- disables Bun's idle timeout for streaming requests (`server.timeout(req, 0)`);
- sets `x-accel-buffering: no` and `cache-control: no-cache`.

Generations that run longer than 300 seconds will still be cut off by the
platform mid-stream. For tasks expected to exceed five minutes, ask for shorter
outputs, deploy the same server on a non-Vercel Bun host, or use Pro/Enterprise
extended max duration.

</details>

<details>
<summary>Local development and tests</summary>

```sh
bun install
ZENMODULE_API_KEY=change-me bun server.ts
bun test
```

Example requests:

```sh
curl http://127.0.0.1:8788/v1/models \
  -H "Authorization: Bearer change-me"

curl http://127.0.0.1:8788/v1/chat/completions \
  -H "Authorization: Bearer change-me" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "big-pickle",
    "stream": false,
    "messages": [{"role": "user", "content": "Say hi in two words."}]
  }'

curl http://127.0.0.1:8788/v1/responses \
  -H "Authorization: Bearer change-me" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "subq-savant-1.4",
    "stream": true,
    "input": "Say hi in two words."
  }'
```

</details>

<details>
<summary>Deploy to Vercel</summary>

Follow the [Quick Start](#quick-start-vercel) above, or import the repository
manually. The repository root is the project root.

1. Import the repository.
2. Add `ZENMODULE_API_KEY` in Project Settings → Environment Variables.
3. Deploy. `vercel.json` sets `bunVersion: "1.4.x"`, `bun.lock` + `server.ts`
   select the Bun framework preset, and `functions["server.ts"].maxDuration` is
   `300`.

</details>
