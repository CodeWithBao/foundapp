FROM golang:1.26.5-alpine AS build
WORKDIR /source
ENV GOTOOLCHAIN=local
COPY backend/go.mod backend/go.sum ./
RUN go mod download
COPY backend/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-w -s" -o /server ./cmd/server
FROM alpine:3.23
RUN apk add --no-cache ca-certificates tzdata && adduser -D -u 10001 staging
WORKDIR /app
COPY --from=build /server /app/server
COPY infra/staging/backend-entrypoint.sh infra/staging/readiness.sh /app/
RUN chmod 755 /app/*.sh
USER staging
ENTRYPOINT ["/app/backend-entrypoint.sh"]
