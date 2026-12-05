# 自托管 LLM 网关：13 类上游统一成 OpenAI 兼容地址，
# 多 Key 轮换、排队重试、额度与余额熔断自动切换，附带实时监控与用量日报。
#
# 构建（在部署目录，与 app/ 同级）：
#   docker build -t llm-gateway:v22-r15 .
#
# 注意：本仓库零 npm 依赖，没有 package.json，因此不执行 npm install，
# 也不 COPY package.json（原交接文档里的这一行会直接导致构建失败）。
FROM node:20-alpine

WORKDIR /app

# 只拷程序本体。
# 不要 COPY data/     —— 里面有上游 Key、邮件授权码、请求归档
# 不要 COPY secrets/  —— 加密密钥文件
# 不要 COPY runtime/  —— wb2api.exe 是 Windows 程序，Linux 容器跑不了
COPY app/ ./app/

ENV NODE_ENV=production \
    DATA_DIR=/app/data \
    PORT=8999 \
    TZ=Asia/Shanghai

RUN mkdir -p /app/data

EXPOSE 8999

# 用 /usage/api/health 而不是 /：首页体积大，且不能代表进程真的可用
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||8999)+'/usage/api/health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "app/proxy.js"]
