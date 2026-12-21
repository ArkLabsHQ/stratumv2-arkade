# syntax=docker/dockerfile:1
FROM golang:1.27.4-bookworm AS build

ARG GOOS=linux
ARG GOARCH=amd64
ENV CGO_ENABLED=0 GOOS=${GOOS} GOARCH=${GOARCH}
WORKDIR /src

COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download

COPY . .
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    go build -trimpath -o /out/arkvm . && \
    if [ "$GOOS" = "windows" ]; then mv /out/arkvm /out/arkvm.exe; fi

FROM scratch
COPY --from=build /out/ /
