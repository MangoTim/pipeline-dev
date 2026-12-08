# syntax=docker/dockerfile:1.7
# HKU ENGG Intranet demo — single combined port (api + React bundle).
# Build with oven/bun:1.3 (matches local dev), runtime on oven/bun:1.3-alpine.
# Listens on $PORT (default 8093), serves /api/* + /health + static dist/.
#
# ---------------------------------------------------------------------------
# Environment variables
# ---------------------------------------------------------------------------
# REQUIRED — the container refuses to start without them:
#   DB_HOST                 PostgreSQL host for THIS deployment.
#                           No default is baked in on purpose: the image used
#                           to carry the provider's development host, so a
#                           customer who forgot to override it got a silent
#                           connection timeout instead of a clear error.
#   DB_USER                 The dedicated application role (e.g. intranet_app).
#   SSO_COOKIE_SECRET       >= 32 random bytes. Signs the session cookies AND
#                           derives the AES-256-GCM key that seals the Entra
#                           client secret at rest. Generate with:
#                             openssl rand -base64 48
#                           Rotating it invalidates existing sessions AND
#                           makes the stored Entra client secret unreadable
#                           (it must be re-entered on /admin/sso).
#
# OPTIONAL — defaults shown:
#   HOST=0.0.0.0            Listen address.
#   PORT=8093               Listen port (the combined api + SPA port).
#   DB_PORT=5432            PostgreSQL port.
#   DB_NAME=engg_intranet   Database name.
#   DB_PASSWORD             Set it unless pg_hba trusts the connection.
#   APP_TIMEZONE            IANA zone for the leave digests, e.g.
#                           Asia/Hong_Kong. Default Asia/Hong_Kong. The admin
#                           UI can override this at runtime (Admin → Email).
#   DB_CONNECT_TIMEOUT_MS   Per-connection timeout. Default 5000.
#   DB_RECONNECT_INTERVAL_MS
#                           Retry cadence while the database is down.
#                           Default 5000.
#   BACKUP_DIR              Where DB dumps are written. Default
#                           /app/backups (the volume below).
# ---------------------------------------------------------------------------

# Bun 1.4, not 1.3: the 1.3-alpine base was last published 2026-05-13 and
# is frozen — 7 HIGH CVEs sit in its openssl/busybox and no newer 1.3 tag
# exists to pull. The 1.4-alpine base scans 0 HIGH / 0 CRITICAL.
ARG BUN_VERSION=1.4

# ---------- Stage 1: install + build ----------
# The builder stays on the Debian variant on purpose: vite's toolchain
# (lightningcss, rolldown, esbuild) ships platform-native binaries and glibc
# is what they are built against here. Nothing built in this stage is
# executed at runtime, so the builder base can differ from the runtime base.
FROM oven/bun:${BUN_VERSION} AS builder
WORKDIR /app

# Frontend deps (React, Vite, types)
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

# Backend deps (Express, pg)
COPY server/package.json server/bun.lock ./server/
RUN cd server && bun install --frozen-lockfile

# Source + build the React bundle (vite → ./dist)
COPY . .
RUN bun run build

# ---------- Stage 2: runtime ----------
# Alpine, not the Debian slim variant. The Debian base inherited 100
# HIGH/CRITICAL CVEs (3 of them CRITICAL, all in perl-base) from
# oven/bun:1.3-slim, and the client sees every one of them in the Aqua
# console. The alpine base carries 0 HIGH / 0 CRITICAL instead.
# Nothing here is a glibc binary: the shipped code is the vite bundle plus
# pure-JS server deps (cors, express, jose, nodemailer, pg), so musl is safe.
FROM oven/bun:${BUN_VERSION}-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8093 \
    DB_PORT=5432 \
    DB_NAME=engg_intranet \
    APP_TIMEZONE=Asia/Hong_Kong \
    BACKUP_DIR=/app/backups

# Bundle artifacts
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/public ./public
COPY --from=builder /app/index.html ./index.html
COPY --from=builder /app/src ./src
COPY --from=builder /app/server ./server
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/bun.lock ./bun.lock
COPY --from=builder /app/tsconfig.json ./tsconfig.json
COPY --from=builder /app/vite.config.ts ./vite.config.ts

# Backup snapshots (volume-mounted in run command)
RUN mkdir -p /app/backups

# Run as the image's non-root 'bun' user (uid 1000). Aqua's `root_user`
# assurance control flags a root-running image as Non-compliant, which fails
# the CI gate on "Image Is Compliant".
#
# NOTE for the rootless deployment on 192.168.147.105 (user `rhai`): the
# container process now runs as uid 1000, which rootless podman maps to a
# subuid — NOT to rhai's own uid. The bind-mounted backups directory must
# therefore be writable by it:
#     chmod 0777 /home/rhai/hku-intranet/backups
# or run with `--userns=keep-id:uid=1000,gid=1000` so the process maps back
# to rhai.
RUN chown -R bun:bun /app
VOLUME ["/app/backups"]

EXPOSE 8093

# Liveness only. /health answers as long as the process is up, even when the
# database is unreachable — the app then runs in degraded mode and reconnects
# on its own. Probing /health/ready here would turn a database outage into a
# container restart loop, which is the wrong remedy. Use /health/ready from
# the orchestrator's readiness probe instead.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e 'fetch("http://127.0.0.1:"+(process.env.PORT||8093)+"/health").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))'

USER bun

CMD ["bun", "run", "server/src/index.ts"]
