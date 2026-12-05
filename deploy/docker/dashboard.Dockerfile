# syntax=docker/dockerfile:1
# The Ayana dashboard (Next.js), served as a standalone Node server.
# Built from the repository root:  docker build -f deploy/docker/dashboard.Dockerfile .
#
# Browsers only talk to the dashboard: it passes /edge-api/* on to the engine at
# AYANA_API_INTERNAL (inside the Docker network), WebSockets included. Both are written in at
# build time, so changing them means building the image again. Set NEXT_PUBLIC_API_URL to a
# full address instead (https://ayana-api.example.com) to have browsers call the API directly.

ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-alpine AS base
ARG PNPM_VERSION=11.0.9
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 NEXT_TELEMETRY_DISABLED=1
RUN corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate
WORKDIR /repo

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/dashboard/package.json apps/dashboard/
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter dashboard...

FROM deps AS build
COPY apps/dashboard apps/dashboard
ARG NEXT_PUBLIC_API_URL=/edge-api
ARG AYANA_API_INTERNAL=http://ayana:9090
ENV NEXT_PUBLIC_API_URL=${NEXT_PUBLIC_API_URL} AYANA_API_INTERNAL=${AYANA_API_INTERNAL} NEXT_OUTPUT=standalone
RUN pnpm --filter dashboard build

FROM node:${NODE_VERSION}-alpine
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
COPY --from=build --chown=node:node /repo/apps/dashboard/.next/standalone ./
COPY --from=build --chown=node:node /repo/apps/dashboard/.next/static ./apps/dashboard/.next/static
COPY --from=build --chown=node:node /repo/apps/dashboard/public ./apps/dashboard/public
USER node
EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
    CMD wget -qO- http://127.0.0.1:3000/login >/dev/null || exit 1

CMD ["node", "apps/dashboard/server.js"]
