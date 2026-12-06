#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
command -v node >/dev/null 2>&1 || { printf '%s
' 'UniFind requires Node.js24 LTS. Install it yourself, then retry.' >&2; exit 1; }
node -e "if(Number(process.versions.node.split('.')[0])<24){console.error('UniFind requires Node.js24 LTS or newer');process.exit(1)}"
exec node "$ROOT/scripts/portable/unifind.mjs" status --mode failover-staging "$@"
