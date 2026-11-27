# syntax=docker/dockerfile:1

# Stage 1: build — install all deps (incl. dev) and compile TypeScript.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
# The cache mount keeps downloaded packages between builds, so a build that
# stalls and is restarted reuses what it already fetched. The fetch flags drop
# a dead connection after 60 s and retry, instead of npm's default 5 minutes.
RUN --mount=type=cache,target=/root/.npm \
    npm ci --fetch-retries=5 --fetch-timeout=60000 --fetch-retry-mintimeout=10000 --fetch-retry-maxtimeout=60000
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# Stage 2: runtime — only production deps + compiled JS. Build tools never
# reach the final image, so it stays small and has a smaller attack surface.
FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
USER node
# Default command runs the API; compose overrides it for the worker.
CMD ["node", "dist/api/index.js"]
