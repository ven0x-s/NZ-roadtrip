# NZ-roadtrip: kleine Node-server zonder dependencies (zie HANDOVER.md / DEPLOY.md)
FROM node:22-alpine

# De app draait als niet-root gebruiker. Standaard UID 1002 / GID 100 = gebruiker "ant" en groep
# "users" op de Ugreen NAS, zodat bestanden in de datamap ook via SSH als ant te beheren zijn.
# Andere waarden: docker compose build --build-arg APP_UID=... --build-arg APP_GID=...
ARG APP_UID=1002
ARG APP_GID=100

RUN set -eu; \
    if ! getent group "${APP_GID}" >/dev/null; then addgroup -g "${APP_GID}" app; fi; \
    GROUP_NAME="$(getent group "${APP_GID}" | cut -d: -f1)"; \
    adduser -D -H -u "${APP_UID}" -G "${GROUP_NAME}" -s /sbin/nologin app; \
    mkdir -p /data && chown "${APP_UID}:${APP_GID}" /data

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    DATA_DIR=/data \
    SEED_DIR=/app/data \
    BACKUP_KEEP=30

WORKDIR /app

# De hele (via .dockerignore gefilterde) context, eigendom van root en dus alleen-lezen voor de app.
# De server serveert zelf alleen een allowlist (index.html, sw.js, manifest, assets/, icons/).
COPY . .

USER app
EXPOSE 8080
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/api/health" >/dev/null || exit 1

CMD ["node", "server.js"]
