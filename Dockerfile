# Base image pinned to the validated Node 22 line (owner decision O20a, 2026-12-01). The default is the exact version
# tag; a registry digest cannot be resolved offline, so none is written here. For a release build the operator resolves
# the digest on the build host (docker buildx imagetools inspect node:22.23.4-bookworm-slim), records it in the release
# evidence and builds with:  --build-arg NODE_IMAGE=node:22.23.4-bookworm-slim@sha256:<digest>
ARG NODE_IMAGE=node:22.23.4-bookworm-slim
FROM ${NODE_IMAGE}
# Release identification (4.7.1). Must equal package.json "version" and the docker-compose.yml image tag
# (checked by test/release-version.test.cjs).
LABEL org.opencontainers.image.title="shotcaller" \
      org.opencontainers.image.version="4.7.1"
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ ffmpeg && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
EXPOSE 8787
CMD ["node", "src/index.js"]
