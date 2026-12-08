# 多阶段构建：不需要在镜像里保留 devDependencies（本项目零运行时依赖）
#
# Node 22 起 `node:sqlite` 稳定可用（22.13+ 免 flag），用量统计依赖它。
# 不能用 Node 20 —— 那个版本完全没有 node:sqlite。
FROM node:22-alpine

# 非 root 运行。
# ⚠️ uid/gid 固定为 10001，宿主机挂载数据目录时需要与之匹配：
#     sudo chown -R 10001:10001 ./data
#     （或 chmod 777，但不推荐）
# 不匹配的典型症状：启动即报 EACCES: permission denied, open '/app/data/config.json.*.tmp'
RUN addgroup -g 10001 -S gateway \
 && adduser -u 10001 -S gateway -G gateway

WORKDIR /app

# 只拷运行需要的文件。顺序：变化少的在前，最大化层缓存。
COPY package.json ./
COPY src ./src

# 数据目录（账号池 / 配置 / 日志 / usage.db），由 compose 挂卷覆盖
RUN mkdir -p /app/data && chown -R gateway:gateway /app

USER gateway

ENV NODE_ENV=production \
    CBG_HOST=0.0.0.0 \
    CBG_PORT=8327 \
    CBG_DATA_DIR=/app/data

# ⚠️ 容器内必须监听 0.0.0.0，否则宿主机的端口映射无法转发（docker-proxy 连不上
# 容器内的 127.0.0.1）。对外暴露由 compose 的 ports 绑定到宿主回环来控制，
# 见 docker-compose.yml 的 "127.0.0.1:8327:8327"。
EXPOSE 8327

# 健康检查用 Node 自己发请求，避免镜像里装 curl
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.CBG_PORT||8327)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/index.js"]
