# Konryu control plane. Build from the repository root: it needs shared/.
FROM node:24-slim
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev
COPY shared /app/shared
COPY server/src ./src
COPY server/public ./public
ENV NODE_ENV=production DB_PATH=/data/konryu.sqlite
VOLUME /data
EXPOSE 8080
CMD ["node", "src/index.ts"]
