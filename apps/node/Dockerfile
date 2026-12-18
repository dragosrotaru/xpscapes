FROM node:24-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends git openssh-client ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && npm install --global --no-audit --no-fund pnpm@10.29.3

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/scape-core/package.json packages/scape-core/
COPY packages/plugins/package.json packages/plugins/
COPY apps/node/package.json apps/node/

RUN pnpm install --frozen-lockfile --filter @xpscapes/node...

COPY packages/protocol/src ./packages/protocol/src
COPY packages/scape-core/src ./packages/scape-core/src
COPY packages/plugins ./packages/plugins
COPY apps/node ./apps/node

RUN mkdir -p /data /keys && chown -R node:node /data /keys /app

ENV XPS_NODE_HOST=0.0.0.0
ENV XPS_NODE_PORT=4180
ENV XPS_NODE_DATA=/data
ENV XPS_NODE_KEY_PATH=/keys/node-key.pem

VOLUME ["/data", "/keys"]
EXPOSE 4180

USER node
CMD ["node", "apps/node/src/server.ts"]
