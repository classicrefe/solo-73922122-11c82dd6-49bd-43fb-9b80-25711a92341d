# 前端构建
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json vite.config.ts index.html ./
COPY src ./src
RUN npm run build

# 运行镜像：零依赖 Node 服务（静态文件 + 题目列表 API + 音频流）
FROM node:22-alpine
ENV NODE_ENV=production \
    PORT=8080 \
    AUDIO_DIR=/audio \
    DIST_DIR=/app/dist
WORKDIR /app
COPY server/server.js ./server.js
COPY --from=build /app/dist ./dist
EXPOSE 8080
CMD ["node", "server.js"]
