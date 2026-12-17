# syntax=docker/dockerfile:1

FROM node:24-alpine AS app-files
WORKDIR /build
COPY package.json LICENSE README.md ./
COPY src ./src

FROM node:24-alpine AS runtime

LABEL org.opencontainers.image.title="Converter Studio Self-Hosted Workbench" \
      org.opencontainers.image.description="Self-hosted offline-first file conversion workbench with watched NAS folders and optional Converter Studio Cloud API (615 formats)." \
      org.opencontainers.image.url="https://converter.studio" \
      org.opencontainers.image.documentation="https://converter.studio/developers" \
      org.opencontainers.image.source="https://github.com/tariksucu/converter-studio-workbench" \
      org.opencontainers.image.vendor="Converter Studio" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="1.0.0"

RUN apk add --no-cache \
      ca-certificates \
      ffmpeg \
      qpdf \
      poppler-utils \
    && mkdir -p /app /data/input /data/output \
    && chown -R 1000:1000 /app /data

WORKDIR /app
COPY --from=app-files --chown=1000:1000 /build/package.json /build/LICENSE /build/README.md ./
COPY --from=app-files --chown=1000:1000 /build/src ./src

ENV NODE_ENV=production \
    CONTAINER=1 \
    HOST=0.0.0.0 \
    PORT=8080

USER 1000:1000
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "src/server.mjs"]
