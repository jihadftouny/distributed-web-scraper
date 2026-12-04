# syntax=docker/dockerfile:1
#
# The ui container (ADR-017): Vite builds the React app in a Node stage, then
# only the built files go into a small nginx image, which serves them and
# forwards /api/* to the API (nginx.conf). No Node in the final image.

# The same Node base as the api and worker images (already on the machine).
ARG NODE_IMAGE=node:22-bookworm-slim

# ---- build: install, type-check and build into dist/ ------------------------------
FROM ${NODE_IMAGE} AS build
WORKDIR /ui
COPY package.json package-lock.json ./
# As in the main Dockerfile: the cache mount keeps downloaded packages between
# builds, and the fetch flags drop a dead connection after 60 s and retry.
RUN --mount=type=cache,target=/root/.npm \
    npm ci --fetch-retries=5 --fetch-timeout=60000 --fetch-retry-mintimeout=10000 --fetch-retry-maxtimeout=60000
COPY tsconfig.json vite.config.ts index.html ./
COPY src ./src
RUN npm run build

# ---- ui: nginx serving dist/ -------------------------------------------------------
FROM nginx:1.28-alpine AS ui
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /ui/dist /usr/share/nginx/html
EXPOSE 80
