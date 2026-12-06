#!/bin/sh
set -eu
export STAGING_PROXY_SECRET="$(cat /run/secrets/proxy_secret)"
[ -n "$STAGING_PROXY_SECRET" ]
# Never expand nginx variables such as $uri, $host, $http_origin.
envsubst '${STAGING_ORIGIN} ${STAGING_PROXY_SECRET}' < /etc/nginx/staging.conf.template > /etc/nginx/conf.d/default.conf
