#!/bin/sh
set -eu
export DATABASE_URL=""
export DB_PASSWORD="$(cat /run/secrets/db_password)"
export JWT_SECRET="$(cat /run/secrets/jwt_secret)"
export ORIGIN_PROXY_SECRET="$(cat /run/secrets/proxy_secret)"
[ -n "$DB_PASSWORD" ] && [ -n "$JWT_SECRET" ] && [ -n "$ORIGIN_PROXY_SECRET" ]
exec /app/server
