# The runner: starts the Agent's sessions in containers and builds devailoop-agent-base. It alone is
# given the Docker socket, which is root-equivalent on the PC it runs on, so it is published as source
# (https://github.com/<owner>/devailoop-runner) and as the only public image. This file builds from
# that source alone: the context is the root of the public repository, or of DevAILoop's repository.
#   docker build -f apps/runner/Dockerfile --build-arg DEVAILOOP_VERSION=1.2.3 .

FROM node:24-bookworm-slim AS bundle
# The bundler, at the version DevAILoop's repository pins (a test keeps them equal).
ARG ESBUILD_VERSION=0.28.2
# The runner's one dependency from outside the repository (the Kubernetes backend's API client), bundled
# into the runner, at the version DevAILoop's lockfile resolves (a test keeps them equal). Its own
# dependencies are not pinned here: the public repository has no lockfile yet.
ARG KUBERNETES_CLIENT_VERSION=2.0.2
WORKDIR /app
RUN npm install --no-save --no-package-lock --ignore-scripts esbuild@${ESBUILD_VERSION} @kubernetes/client-node@${KUBERNETES_CLIENT_VERSION}
COPY apps/runner apps/runner
COPY packages/runner-shared packages/runner-shared
RUN node apps/runner/bundle.mjs /out

FROM node:24-bookworm-slim AS runner
# CA certificates: the buildx client in this container fetches registry tokens over HTTPS for the builder (FROM node:..., FROM alpine:...).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*
# The runner's own version (semver, independent of the server's); the runner tells the worker, which reports it to the server.
ARG DEVAILOOP_VERSION=dev
ENV DEVAILOOP_VERSION=$DEVAILOOP_VERSION
# The version again as the image's label: a runner that updates itself reads the target's version from the
# signed image (not from the request) to refuse a downgrade. The parity build and the pushed build both pass
# the same build argument, so their configs still match.
LABEL org.opencontainers.image.version=$DEVAILOOP_VERSION
COPY --from=docker:28-cli /usr/local/bin/docker /usr/local/bin/docker
# cosign: the runner checks the signature of the image it updates itself to (src/self-update.ts). Pinned by tag,
# as docker:28-cli is; the digest is still to be added.
COPY --from=ghcr.io/sigstore/cosign/cosign:v2.5.3 /ko-app/cosign /usr/local/bin/cosign
# buildx: the runner builds Environment images with `docker buildx build` in a docker-container builder of its own (src/builder.ts), so the builder's limits apply.
COPY --from=docker:28-cli /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
# compose: an update on an install with compose.yaml (the server's file) beside compose.override.yaml runs `docker compose up -d`
# from a helper container (src/compose-update.ts). Version 2.24 or later is needed (for `required: false` in env_file).
COPY --from=docker:28-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
WORKDIR /app
COPY --from=bundle /out/ /app/
# The compose file this release carries: the helper replaces the user's unedited compose.yaml with it, pinned to this image.
COPY deploy/worker/compose.yaml /app/compose/compose.yaml
ENV NODE_ENV=production
CMD ["node", "/app/dist/main.js"]
