FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY angular.json tsconfig.json ./
COPY src ./src
COPY media ./media
RUN npm run build

FROM node:24-alpine AS runtime
ENV NODE_ENV=production PORT=3000 DB_PATH=/app/data/store.sqlite
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && mkdir -p data && chown node:node data
COPY --from=build /app/dist ./dist
COPY server ./server
COPY media ./media
COPY css ./css
COPY index.html prices.html location.html pictures.html contact.html ./
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD wget --quiet --spider http://127.0.0.1:3000/api/health || exit 1
CMD ["node", "server/index.mjs"]
