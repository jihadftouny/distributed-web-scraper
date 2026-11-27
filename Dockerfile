# syntax=docker/dockerfile:1
#
# One Debian base for every image (node:22-bookworm-slim), two targets:
#   api     no browser, the smallest runtime
#   worker  plus Chromium's headless shell and the system libraries it needs
#
# Why Debian and not Alpine: Playwright's Chromium is built against glibc and
# doesn't run on Alpine (musl). Rejected: keeping the api on Alpine and only
# the worker on Debian. Two bases mean two base downloads and two sets of
# system behaviour to debug, to save about 100 MB on one image.
ARG NODE_IMAGE=node:22-bookworm-slim

# ---- build: all deps (incl. dev), compile TypeScript, drop dev deps ----------
FROM ${NODE_IMAGE} AS build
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

# ---- runtime-base: production deps only, shared by both targets -------------
# node_modules comes before the app code: it only changes when package-lock
# does, so the worker's browser layer below stays cached across code changes.
FROM ${NODE_IMAGE} AS runtime-base
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
COPY --from=build /app/node_modules ./node_modules

# ---- api ---------------------------------------------------------------------
FROM runtime-base AS api
COPY --from=build /app/dist ./dist
USER node
CMD ["node", "dist/api/index.js"]

# ---- worker ------------------------------------------------------------------
FROM runtime-base AS worker
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
# apt on an unstable connection: retry each package 5 times, drop a dead
# connection after 60 s, and keep downloaded .deb files in a build cache so a
# restarted build doesn't fetch them again.
RUN rm -f /etc/apt/apt.conf.d/docker-clean \
 && printf 'Acquire::Retries "5";\nAcquire::http::Timeout "60";\nAcquire::https::Timeout "60";\nBinary::apt::APT::Keep-Downloaded-Packages "true";\n' > /etc/apt/apt.conf.d/80-unstable-network
# Chromium's system libraries (fonts, nss, gbm...), listed by Playwright itself,
# plus unzip for the browser below.
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    apt-get update \
 && apt-get install -y --no-install-recommends unzip \
 && node node_modules/playwright-core/cli.js install-deps chromium
# The browser itself. docker/browser-cache/ may hold the zip, downloaded on the
# host with a resumable curl (see docker/browser-cache/README.md); then it is
# installed from that file. Without it (CI), Playwright downloads it.
# A bind mount, not COPY: the 130 MB zip is only lent to this step, so it never
# ends up in an image layer (deleting a copied file later doesn't shrink the image).
RUN --mount=type=bind,source=docker/browser-cache,target=/tmp/browser-cache \
    set -eu; \
    rev=$(node -p "require('./node_modules/playwright-core/browsers.json').browsers.find(b => b.name === 'chromium-headless-shell').revision"); \
    ver=$(node -p "require('./node_modules/playwright-core/browsers.json').browsers.find(b => b.name === 'chromium-headless-shell').browserVersion"); \
    zip="/tmp/browser-cache/chrome-headless-shell-linux64-${ver}.zip"; \
    dir="${PLAYWRIGHT_BROWSERS_PATH}/chromium_headless_shell-${rev}"; \
    if [ -f "$zip" ]; then \
      echo "installing headless shell ${ver} (build ${rev}) from the local zip"; \
      mkdir -p "$dir" && unzip -q "$zip" -d "$dir" && touch "$dir/INSTALLATION_COMPLETE"; \
    else \
      echo "no local zip for ${ver}: downloading with Playwright"; \
      node node_modules/playwright-core/cli.js install --only-shell chromium; \
    fi; \
    chmod -R a+rX "${PLAYWRIGHT_BROWSERS_PATH}"
COPY --from=build /app/dist ./dist
USER node
CMD ["node", "dist/worker/index.js"]
