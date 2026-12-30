# syntax=docker/dockerfile:1.7
# Benefits Scanner worker. Node 24 runs the TypeScript sources directly (type stripping): no build step.
# Build from the repo root: docker build -f backend/Dockerfile -t benefits-scanner-worker .

ARG NODE_IMAGE=node:24-slim

# --- only the package manifests, so the dependency layer is cached until a package.json/lockfile changes
FROM ${NODE_IMAGE} AS manifests
WORKDIR /src
COPY . .
RUN mkdir /out \
  && find . -name package.json -not -path '*/node_modules/*' -exec cp --parents {} /out/ \; \
  && cp package-lock.json /out/

# --- production dependencies for the root + all workspaces
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY --from=manifests /out/ ./
RUN npm ci --omit=dev --workspaces --include-workspace-root --ignore-scripts --no-audit --no-fund \
  && rm -rf node_modules/@benefits-scanner/extension extension \
  && npm cache clean --force

# --- Litestream, pinned release binary verified against the official checksums.txt of v0.5.21
FROM ${NODE_IMAGE} AS litestream-amd64
ADD --checksum=sha256:c6bf22d41d4d33a1b7bdcab72babba74f412d20b3404ac4079dd32902c914cb6 \
  https://github.com/benbjohnson/litestream/releases/download/v0.5.21/litestream-0.5.21-linux-x86_64.tar.gz \
  /tmp/litestream.tar.gz

FROM ${NODE_IMAGE} AS litestream-arm64
ADD --checksum=sha256:9633042e7586712b44412c8e4326175cb27ffd23f44696a2cea82100685be066 \
  https://github.com/benbjohnson/litestream/releases/download/v0.5.21/litestream-0.5.21-linux-arm64.tar.gz \
  /tmp/litestream.tar.gz

FROM litestream-${TARGETARCH} AS litestream
RUN tar -xzf /tmp/litestream.tar.gz -C /usr/local/bin litestream \
  && chmod 0755 /usr/local/bin/litestream \
  && /usr/local/bin/litestream version

# --- runtime
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
  DATA_DIR=/data
WORKDIR /app
RUN groupadd --system --gid 10001 app \
  && useradd --system --uid 10001 --gid app --home-dir /app --no-create-home --shell /usr/sbin/nologin app \
  && mkdir -p /data \
  && chown app:app /data
COPY --from=litestream /usr/local/bin/litestream /usr/local/bin/litestream
COPY --from=deps /app/ ./
COPY package.json package-lock.json ./
COPY packages ./packages
COPY platforms ./platforms
COPY backend ./backend
COPY --chmod=0755 backend/docker/entrypoint.sh ./backend/docker/entrypoint.sh

USER app
VOLUME /data
ENTRYPOINT ["/app/backend/docker/entrypoint.sh"]
CMD ["serve-idle"]
