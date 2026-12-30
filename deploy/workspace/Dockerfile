# One customer's own Clarus, for Teams and Orvaly calls. See README.md.
# Build from the repo root:  docker build -f deploy/workspace/Dockerfile .
FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 PLAYWRIGHT_BROWSERS_PATH=/browsers ZEUS_BROWSER_CHANNEL=bundled
# Exact versions: a surprise update must not reach a customer's meetings.
RUN npm init -y > /dev/null \
    && npm install --save-exact --ignore-scripts tsx@4.20.3 zod@4.6.7 dotenv@17.2.1 playwright@1.66.1 @playwright/test@1.66.1 @modelcontextprotocol/sdk@1.32.2 @azure/msal-node@7.2.5 \
    && npm rebuild esbuild && npm cache clean --force
# For Teams: one browser and a screen for it.
RUN npx playwright install --with-deps chromium \
    && apt-get update && apt-get install -y --no-install-recommends xvfb && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix
COPY apps/teams-bot/src ./apps/teams-bot/src
COPY deploy/workspace ./deploy/workspace
# The locked files live on the volume mounted at /data. Unlocked ones only ever in memory (/dev/shm).
RUN mkdir -p /data && chown node:node /data
ENV VAULT_DIR=/data/vault
EXPOSE 4600
CMD ["node", "deploy/workspace/start.js"]
