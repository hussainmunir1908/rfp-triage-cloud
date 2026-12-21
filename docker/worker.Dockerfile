# syntax=docker/dockerfile:1
# Queue worker: one bundled file, no node_modules in the final image. Build context is the repository root.
ARG NODE_IMAGE=node:22-alpine

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build:worker

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production PORT=8080
WORKDIR /app
# The runtime only needs the node binary. The package managers bundled in the base image carry their own
# dependencies (and their CVEs), so leave them out, and pick up the latest Alpine security patches.
# Changes every CI run, so a cached layer can never hide a newly published Alpine security fix.
ARG SECURITY_PATCH_ID=local
RUN echo "patch level $SECURITY_PATCH_ID" && apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && addgroup -S -g 10001 app && adduser -S -u 10001 -G app app
COPY --from=build --chown=app:app /app/dist/worker.cjs ./worker.cjs
USER app
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "worker.cjs"]
