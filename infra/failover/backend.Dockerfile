# Build only via a sanitized, reviewed allowlist context.
FROM --platform=$BUILDPLATFORM golang:1.26.5-alpine AS build
ARG TARGETOS=linux
ARG TARGETARCH=amd64
ARG BUILD_ID
ARG SOURCE_SHA
WORKDIR /source
ENV GOTOOLCHAIN=local
COPY backend/go.mod backend/go.sum ./
RUN go mod download
COPY backend/ ./
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -ldflags "-X unifind-dntu/internal/buildinfo.Revision=$BUILD_ID" -o /server ./cmd/server \
 && CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -o /healthcheck ./cmd/healthcheck \
 && CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -o /ha-schema ./cmd/ha-schema
FROM alpine:3.23
RUN apk add --no-cache ca-certificates tzdata && adduser -D -u 10001 app
ARG BUILD_ID
ARG SOURCE_SHA
LABEL org.unifind.build-id=$BUILD_ID org.unifind.source-sha=$SOURCE_SHA
WORKDIR /app
COPY --from=build /server /app/server
COPY --from=build /healthcheck /app/healthcheck
COPY --from=build /ha-schema /app/ha-schema
COPY infra/failover/entrypoint.sh /app/entrypoint.sh
RUN chmod 755 /app/entrypoint.sh
USER 10001:10001
ENTRYPOINT ["/app/entrypoint.sh"]
