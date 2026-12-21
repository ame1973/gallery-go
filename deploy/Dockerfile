# syntax=docker/dockerfile:1
# The helper and the final image share exactly the same codec runtime stage.
# Pin the FFmpeg ABI packages and fail the build rather than silently compiling
# against a newer library than the one that will be deployed.
FROM debian:bookworm-slim@sha256:99c0b25c46d0214d5a2091092e7908907dcaecd6a962cde0ac700acee222b6f3 AS codec-runtime
ARG FFMPEG_PACKAGE_VERSION=7:5.1.9-0+deb12u1
RUN apt-get update && apt-get install -y --no-install-recommends \
    libc6 libc-bin \
    libavcodec59=${FFMPEG_PACKAGE_VERSION} \
    libavutil57=${FFMPEG_PACKAGE_VERSION} \
    libswscale6=${FFMPEG_PACKAGE_VERSION} \
    && rm -rf /var/lib/apt/lists/*

FROM codec-runtime AS codec-build
ARG FFMPEG_PACKAGE_VERSION=7:5.1.9-0+deb12u1
RUN apt-get update && apt-get install -y --no-install-recommends --no-upgrade \
    gcc libc6-dev \
    libavcodec-dev=${FFMPEG_PACKAGE_VERSION} \
    libavutil-dev=${FFMPEG_PACKAGE_VERSION} \
    libswscale-dev=${FFMPEG_PACKAGE_VERSION} \
    && rm -rf /var/lib/apt/lists/*
COPY internal/sandbox/native/still_renderer.c /work/still_renderer.c
RUN gcc -std=c11 -O2 -Wall -Wextra -Werror -o /gallerygo-still \
    /work/still_renderer.c -lavcodec -lavutil -lswscale

FROM node:26.15.0-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f AS web
ENV NODE_OPTIONS=--max-old-space-size=384
WORKDIR /build
RUN npm install --global pnpm@11.25.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY web/package.json web/package.json
RUN pnpm install --frozen-lockfile
COPY web web
COPY contracts/search-fixtures.json contracts/search-normalization-tables.json ./contracts/
RUN pnpm build

FROM golang:1.27.5-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS backend
ENV GOMAXPROCS=2 GOMEMLIMIT=512MiB GOFLAGS=-p=1
WORKDIR /build
COPY go.mod go.sum ./
RUN go mod download
COPY cmd cmd
COPY internal internal
COPY migrations migrations
COPY contracts contracts
ARG TARGETOS=linux
ARG TARGETARCH=amd64
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -ldflags='-s -w' -o /gallerygo ./cmd/gallerygo

FROM codec-runtime
RUN mkdir -p /data /cache /app/web /app/config /usr/local/libexec && chown -R 65532:65532 /data /cache /app
COPY --from=backend /gallerygo /usr/local/bin/gallerygo
COPY --from=codec-build /gallerygo-still /usr/local/libexec/gallerygo-still
COPY --from=web /build/web/dist /app/web
COPY docs/licenses /app/licenses
COPY LICENSE /app/licenses/GALLERYGO-MIT.txt
COPY deploy/config.container.yaml /app/config/config.yaml
USER 65532:65532
WORKDIR /app
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["gallerygo", "healthcheck", "--config", "/app/config/config.yaml"]
ENTRYPOINT ["gallerygo"]
CMD ["serve", "--config", "/app/config/config.yaml"]
