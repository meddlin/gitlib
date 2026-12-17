# syntax=docker/dockerfile:1
#
# The Node image is pinned by digest, resolved from Docker Hub's official `node` repository. Docker uses the digest;
# the tag in front of it says which release that is, for people and for Dependabot (a Dockerfile line cannot end in a
# comment). To move to a new release, take the digest of its tag from the official registry, never from a mirror or
# fork:
#   docker buildx imagetools inspect node:<new version>-slim
# and replace tag and digest together, in both stages.

# ---- build ----
# Node 26.15.0
FROM node:26.15.0-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS build
WORKDIR /app

# Install dependencies first so this layer is cached until a manifest changes.
COPY package.json package-lock.json ./
COPY apps/cli/package.json apps/cli/
COPY apps/web/package.json apps/web/
COPY packages/core/package.json packages/core/
COPY packages/appsec/package.json packages/appsec/
RUN npm ci

COPY tsconfig.base.json tsconfig.json ./
COPY packages packages
COPY apps/cli apps/cli
COPY apps/web apps/web
# The web app is the product; the CLI ships alongside it for `gitlib backup`, `gitlib reindex`, etc.
RUN npm run build -w @gitlib/web && npm run build -w gitlib

# Drop dev dependencies; the server bundle still imports react, tanstack, etc. at runtime.
RUN npm prune --omit=dev

# ---- runtime ----
# Node 26.15.0
FROM node:26.15.0-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818
ENV NODE_ENV=production \
    PORT=4000 \
    GITLIB_HOME=/data

# git: the web app shells out to it for remotes (GitHub tabs, community scores) and the contribution graph.
# safe.directory: repos that were already on the host are owned by whoever owns them there, not by the container
# user, and git refuses to read those without it. Only your own repositories are mounted.
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && git config --system --add safe.directory '*'

WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules node_modules
COPY --from=build --chown=node:node /app/package.json package.json
COPY --from=build --chown=node:node /app/packages packages
COPY --from=build --chown=node:node /app/apps/web/package.json apps/web/package.json
COPY --from=build --chown=node:node /app/apps/web/server.mjs apps/web/server.mjs
COPY --from=build --chown=node:node /app/apps/web/dist apps/web/dist
COPY --from=build --chown=node:node /app/apps/cli/package.json apps/cli/package.json
COPY --from=build --chown=node:node /app/apps/cli/dist apps/cli/dist
RUN ln -s /app/apps/cli/dist/bin.js /usr/local/bin/gitlib

# Config + SQLite live in /data (a volume); repositories are bind-mounted from the host at /home/node/git,
# which is the default scan root (~/git) for the node user and where "Clone locally" writes. Nothing is
# cloned into the image or a container layer: with no mount, clones would vanish with the container.
# /backups is where `gitlib backup` writes.
# /data/appsec-key is where the appsec-key volume is mounted: the folder of appsec's secret-hashing key, shared
# read-only with the scan runner. Owner node (1000), group 10001 (the runner's group), setgid and 2750, as the runner
# image makes it, so the key web writes there is 0640 with the runner's group (docs/runbook.md, "Secret scanning").
RUN mkdir -p /data /backups /home/node/git && chown node:node /data /backups /home/node/git \
    && install -d -o node -g 10001 -m 2750 /data/appsec-key
USER node
WORKDIR /app/apps/web

EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "server.mjs"]
