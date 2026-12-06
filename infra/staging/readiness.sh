#!/bin/sh
set -eu
body="$(wget -q -T 3 -O - http://127.0.0.1:8080/health)"
printf '%s' "$body" | grep -Eq '"status"[[:space:]]*:[[:space:]]*"ok"'
printf '%s' "$body" | grep -Eq '"db"[[:space:]]*:[[:space:]]*"ok"'
