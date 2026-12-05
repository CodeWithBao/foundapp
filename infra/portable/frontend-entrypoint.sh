#!/bin/sh
set -eu
umask 077
# Generated full-local hex only: no config injection, secret arguments or logs.
secret="$(cat /run/secrets/proxy_secret)"
[ "${#secret}" -eq 64 ] || exit 1
case "$secret" in *[!0-9a-f]*) exit 1;; esac
# BusyBox awk reads the secret from the file, never from process arguments.
awk 'FNR==NR { secret=$0; next } { gsub(/__ORIGIN_SECRET__/,secret); print }' \
    /run/secrets/proxy_secret /etc/unifind/nginx.conf.template > /tmp/nginx.conf
unset secret
exec nginx -c /tmp/nginx.conf -g 'daemon off;'
