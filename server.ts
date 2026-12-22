import { handler, logger } from "./zenmodule.ts";

// Vercel's Bun preset detects this top-level Bun.serve() call. Locally, port
// and hostname apply; on Vercel they are ignored.
const server = Bun.serve({
  hostname: process.env.HOST ?? "127.0.0.1",
  port: Number(process.env.PORT ?? 8788),
  fetch(req, srv) {
    return handler(req, srv);
  },
});

if (import.meta.main) {
  logger.info("server_started", {
    url: server.url.href,
    runtime: "bun",
    bunVersion: process.versions.bun,
  });
}
