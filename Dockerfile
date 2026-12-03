# syntax=docker/dockerfile:1

ARG NODE_IMAGE=node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a

# Shared base: Node plus the pnpm version pinned in package.json (packageManager).
FROM ${NODE_IMAGE} AS base
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# Build: all dependencies, compile TypeScript to dist/.
FROM base AS build
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

# Production dependencies only.
FROM base AS prod-deps
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --prod --frozen-lockfile

# Runtime: production dependencies and dist/ only, no pnpm, no sources, no secrets.
FROM ${NODE_IMAGE} AS runtime
LABEL org.opencontainers.image.title="defi-lens-mcp" \
      org.opencontainers.image.description="Read-only MCP server of DeFi data for AI agents" \
      org.opencontainers.image.source="https://github.com/mik3dev/defi-lens-mcp" \
      org.opencontainers.image.licenses="MIT"
WORKDIR /app
ENV NODE_ENV=production \
    TRANSPORT=http \
    HOST=0.0.0.0 \
    PORT=3000
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json LICENSE ./
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["node", "dist/index.js"]
