# Only scripts/portable/build-context.mjs output is a supported context.
FROM --platform=$BUILDPLATFORM node:24-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY index.html vite.config.js postcss.config.js tailwind.config.js ./
COPY scripts/seo/ ./scripts/seo/
COPY src/ ./src/
COPY public/ ./public/
# Public routing flags only. No secrets or host .env may enter this build.
ENV VITE_API_BASE_URL=/api/v1 VITE_ENABLE_MOCKS=false
RUN npm run build

FROM nginx:1.28-alpine
ARG BUILD_ID
ARG SOURCE_SHA
LABEL org.unifind.build-id=$BUILD_ID org.unifind.source-sha=$SOURCE_SHA
COPY --from=builder /app/dist /usr/share/nginx/html
COPY infra/portable/nginx.conf.template /etc/unifind/nginx.conf.template
COPY infra/portable/frontend-entrypoint.sh /app/frontend-entrypoint.sh
RUN chmod 755 /app/frontend-entrypoint.sh && chown -R 10001:10001 /etc/nginx/conf.d /usr/share/nginx/html
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["/app/frontend-entrypoint.sh"]
