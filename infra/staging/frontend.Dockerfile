FROM node:24-alpine AS build
WORKDIR /source
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html vite.config.js postcss.config.js tailwind.config.js ./
COPY src/ ./src/
COPY scripts/seo/ ./scripts/seo/
COPY public/ ./public/
ENV VITE_API_BASE_URL=/api/v1
RUN npm run build
FROM nginx:1.28-alpine
COPY --from=build /source/dist /usr/share/nginx/html
COPY infra/staging/nginx.conf.template /etc/nginx/staging.conf.template
COPY infra/staging/frontend-entrypoint.sh /docker-entrypoint.d/40-staging.sh
RUN chmod 755 /docker-entrypoint.d/40-staging.sh
