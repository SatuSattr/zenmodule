FROM oven/bun:1.4-alpine

WORKDIR /app

# Dependencies first so source edits do not re-run the install layer.
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile

COPY server.ts zenmodule.ts chat-responses.ts ./
COPY src ./src
COPY media ./media

# Inside a container the server must listen on all interfaces.
ENV HOST=0.0.0.0
ENV PORT=8788
EXPOSE 8788

USER bun
CMD ["bun", "server.ts"]
