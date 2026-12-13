FROM node:24-trixie AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json vite.config.ts ./
COPY src ./src
COPY web-client ./web-client
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24-trixie
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg python3-venv \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/streamlink \
    && /opt/streamlink/bin/pip install --no-cache-dir streamlink==8.4.0 \
    && ln -s /opt/streamlink/bin/streamlink /usr/local/bin/streamlink \
    && install -d -o node -g node -m 750 /run/rec-live-tronic
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
COPY package.json ./
USER node
CMD ["node", "dist/container.js"]
