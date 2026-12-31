# ==============================================================================
# Multi-stage Dockerfile for mcp-server-email
# 所有依赖安装与构建均固定在宿主机原生架构 ($BUILDPLATFORM) 执行，避免 QEMU 模拟 arm64
# 触发 Illegal instruction 卡死；运行期依赖均为纯 JS，可直接复用至目标架构镜像。
# ==============================================================================

# Stage 0: 原生架构 pnpm 基础层（共享 pnpm 准备与锁文件配置）
FROM --platform=$BUILDPLATFORM node:22-alpine AS pnpm-base

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10 --activate

# 必须一并拷贝 pnpm-workspace.yaml 与 .npmrc，确保 overrides 与锁文件校验一致
COPY package.json pnpm-lock.yaml* pnpm-workspace.yaml* .npmrc* ./

# Stage 1: 编译构建阶段
FROM pnpm-base AS builder

RUN pnpm install --frozen-lockfile

COPY tsconfig.json tsup.config.ts ./
COPY src/ ./src/

RUN pnpm build

# Stage 2: 生产依赖安装阶段（在原生架构执行，跳过脚本且剔除全部开发期原生工具链）
FROM pnpm-base AS prod-deps

RUN pnpm install --prod --frozen-lockfile --ignore-scripts

# Stage 3: 最小生产运行镜像（目标架构纯净 Node 环境，不运行 corepack/pnpm）
FROM node:22-alpine AS runner

WORKDIR /app
ENV NODE_ENV=production

# 拷贝 package.json 供运行期读取真实版本号
COPY package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

# 默认切换非 root 用户
USER node

# SSE 模式端口暴露 (可选)
EXPOSE 3000

ENTRYPOINT ["node", "dist/index.js"]
