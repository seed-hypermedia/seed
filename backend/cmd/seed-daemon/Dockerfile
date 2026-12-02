# Build from the root with `docker build . -f ./backend/cmd/seed-daemon/Dockerfile`.

# Use Debian Trixie for glibc compatibility and newer Vulkan SDK (1.4.309+).
# Alpine's musl libc is incompatible with GCC 14's libstdc++ which uses
# glibc-specific symbols (__libc_single_threaded, __isoc23_* functions).
# Bookworm's Vulkan SDK (1.3.239) is too old for llama.cpp's ggml-vulkan.
FROM golang:1.27.3-trixie AS build-base

# Install build dependencies for llama.cpp with Vulkan GPU support.
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential cmake g++ libvulkan-dev glslc \
    && rm -rf /var/lib/apt/lists/*

# Build llama.cpp with Vulkan GPU support (falls back to CPU at runtime if no GPU available).
# Clean any pre-existing build artifacts copied from host to ensure fresh build.
FROM build-base AS llama-build
WORKDIR /code/backend/util/llama-go
COPY backend/util/llama-go ./
RUN rm -rf build llama.cpp/*.o *.o *.a *.so && \
    BUILD_TYPE=vulkan CMAKE_ARGS="-DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DGGML_AVX2=ON -DGGML_AVX=ON -DGGML_AVX512=OFF" make libbinding.a

# Build seed-daemon with llama.cpp support.
FROM build-base AS builder
WORKDIR /code
COPY go.mod go.sum ./
COPY backend/util/llama-go/go.mod backend/util/llama-go/go.sum ./backend/util/llama-go/
# The module proxy occasionally drops a download mid-stream (proxy.golang.org INTERNAL_ERROR);
# retry so one flaky connection does not fail the whole image build.
RUN for attempt in 1 2 3; do go mod download && exit 0; echo "go mod download failed (attempt $attempt), retrying"; sleep 10; done; exit 1
COPY backend ./backend
COPY monitoring ./monitoring
ENV LIBRARY_PATH=/code/backend/util/llama-go
ENV C_INCLUDE_PATH=/code/backend/util/llama-go
ARG COMMIT_HASH
ARG BRANCH
ARG DATE
RUN --mount=type=bind,from=llama-build,source=/code/backend/util/llama-go,target=/code/backend/util/llama-go \
    go install -ldflags="-X 'seed/backend/daemon.commit=$COMMIT_HASH' -X 'seed/backend/daemon.branch=$BRANCH' -X 'seed/backend/daemon.date=$DATE'" ./backend/cmd/seed-daemon/

FROM debian:trixie-slim
RUN groupadd -r render && \
    apt-get update && apt-get install -y --no-install-recommends \
    rsync libvulkan1 mesa-vulkan-drivers libgomp1 ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=builder /go/bin/seed-daemon /usr/local/bin/seed-daemon
COPY --from=builder /code/monitoring/grafana /monitoring/grafana
COPY --from=builder /code/monitoring/prometheus /monitoring/prometheus
EXPOSE 55000 55001 55002
ENV SEED_SERVER_MODE=true
ENV LLAMA_LOG=error
CMD ["/usr/local/bin/seed-daemon"]
