# Browser cache for the worker image

The worker image needs Chromium's headless shell (about 130 MB). On a slow or
unstable connection, download it here first with a resumable command, and the
Docker build installs it from this file instead of downloading it again:

```sh
VER=$(node -p "require('./node_modules/playwright-core/browsers.json').browsers.find(b => b.name === 'chromium-headless-shell').browserVersion")
curl -L -C - --retry 5 --speed-limit 20000 --speed-time 60 \
  -o "docker/browser-cache/chrome-headless-shell-linux64-${VER}.zip" \
  "https://cdn.playwright.dev/builds/cft/${VER}/linux64/chrome-headless-shell-linux64.zip"
```

`-C -` resumes from where a stalled download stopped; re-run it until it
finishes. The zip is git-ignored. Without it (for example in CI), the build
downloads the browser with Playwright.
