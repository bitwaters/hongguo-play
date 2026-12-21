FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN --mount=type=secret,id=proxy_ca if [ -s /run/secrets/proxy_ca ]; then export NODE_USE_ENV_PROXY=1 NODE_EXTRA_CA_CERTS=/run/secrets/proxy_ca; fi && npm ci --no-audit --no-fund
COPY . .
ARG HG_SERIAL_DECODER=0
RUN npm run build && npm prune --offline --omit=dev --no-audit --no-fund \
    && mkdir -p /release/data /release/app/apps/web /release/app/packages /release/app/ops \
    && chmod 0700 /release/data \
    && cp -r NOTICE.md package*.json node_modules /release/app/ \
    && cp -r apps/api /release/app/apps/ \
    && cp -r apps/web/dist /release/app/apps/web/ \
    && mkdir -p /release/app/packages/player/vendor \
    && cp packages/player/vendor/*.LICENSE /release/app/packages/player/vendor/ \
    && cp -r packages/contracts packages/source /release/app/packages/ \
    && cp ops/gateway.mjs ops/access.mjs ops/doctor.mjs /release/app/ops/

FROM node:24-bookworm-slim
ENV NODE_ENV=production CONTAINER=1 DATA_DIR=/data PORT=3100
COPY --from=build --chown=node:node /release/ /
WORKDIR /app
USER node
EXPOSE 3100
CMD ["node","apps/api/main.ts"]
