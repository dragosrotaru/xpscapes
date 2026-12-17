# Only the trusted lockfile enters the networked build. The checkout arrives after networking stops.
FROM node:24-bookworm-slim
ENV CI=true DO_NOT_TRACK=1 npm_config_update_notifier=false
RUN npm install --global --ignore-scripts --no-audit --no-fund pnpm@10.29.3
WORKDIR /cache
COPY pnpm-lock.yaml .
RUN pnpm fetch --ignore-scripts --store-dir /cache/store && rm -rf node_modules
USER node
WORKDIR /work
