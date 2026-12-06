#!/bin/sh
set -eu
# Do not echo secrets, enable shell tracing, or accept literal fallback credentials.
export DATABASE_URL="$(cat /run/secrets/database_url)"
export JWT_SECRET="$(cat /run/secrets/jwt_secret)"
export ORIGIN_PROXY_SECRET="$(cat /run/secrets/proxy_secret)"
[ -n "$DATABASE_URL" ] && [ "${#JWT_SECRET}" -ge 32 ] && [ "${#ORIGIN_PROXY_SECRET}" -ge 32 ]
[ "${HA_MODE:-}" = true ]
[ "${DB_AUTO_MIGRATE:-}" = false ] && [ "${DB_SEED:-}" = false ]
[ "${PROXY_SECURITY_ENABLED:-}" = true ] && [ "${GIN_MODE:-}" = release ]
# Optional custom CA; otherwise retain platform trusted roots. DSN must use verify-full.
if [ ! -s /run/secrets/database_ca ]; then unset PGSSLROOTCERT; fi
exec /app/server
