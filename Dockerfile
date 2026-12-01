FROM node:24.22.1-trixie-slim AS base
WORKDIR /app

FROM base AS deps
COPY package.json package-lock.json* ./
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm ci

FROM deps AS build
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM base AS prod-deps
COPY package.json package-lock.json* ./
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm ci --omit=dev && npm cache clean --force

FROM base
ENV NODE_ENV=production
ENV TZ=Asia/Seoul
ENV PLAYWRIGHT_EXECUTABLE_PATH=/usr/bin/chromium
ENV PLAYWRIGHT_NATIVE_BROWSER=true
WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    chromium \
    xvfb \
    ca-certificates \
    fonts-noto-color-emoji \
  && rm -rf /var/lib/apt/lists/*

COPY --from=prod-deps /app/node_modules ./node_modules
COPY package.json ./package.json
COPY --from=build /app/dist ./dist
COPY --chmod=755 scripts/run-browser-monitor.sh ./scripts/run-browser-monitor.sh

ENTRYPOINT ["/app/scripts/run-browser-monitor.sh"]
CMD ["node", "dist/index.js"]
