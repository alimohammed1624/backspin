FROM oven/bun:1.5.0-alpine AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build:web && bun run build:server

FROM oven/bun:1.5.0-alpine
WORKDIR /app
COPY --from=build /app/dist ./dist
RUN mkdir /data && chown bun:bun /data
USER bun
ENV BACKSPIN_DATA_DIR=/data BACKSPIN_PORT=4680 BACKSPIN_WEB_DIR=/app/dist/web NODE_ENV=production
VOLUME /data
EXPOSE 4680
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD wget -qO- "http://127.0.0.1:${BACKSPIN_PORT}/api/health" || exit 1
# --no-install: never fetch anything while running.
CMD ["bun", "--no-install", "dist/server/main.js"]
