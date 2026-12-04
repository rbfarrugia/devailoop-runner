# devailoop-screenshot: a headless Chromium that takes a screenshot of each design variant the brainstorm chat
# writes (standalone HTML/CSS, from a model, so untrusted). Kept apart from devailoop-agent-base so that normal
# Runs do not get bigger. It needs no display: Chromium runs headless. It is published beside the runner
# image (.github/workflows/images.yml) with the runner's version and the same signature, and a runner pulls it
# the first time a screenshot is asked for.
FROM node:24-bookworm-slim
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers \
    PLAYWRIGHT_SKIP_BROWSER_GC=1
WORKDIR /app
RUN npm install --no-save --no-audit --no-fund playwright-core@1.54.2 \
 && npx playwright-core install --with-deps --only-shell chromium \
 && rm -rf /var/lib/apt/lists/* /root/.npm
COPY --chmod=644 shoot.mjs /app/shoot.mjs
USER 1001:1001
ENTRYPOINT ["node", "/app/shoot.mjs"]
