# Sentinel brain. Builds on x86 (Intel/AMD) and ARM64 NAS boxes.
FROM node:22-bookworm-slim AS build
WORKDIR /app
# Build tools are only needed if a prebuilt SQLite binary isn't available for this CPU.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --no-audit --no-fund || npm install --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim
# OCR (tesseract + poppler), audio conversion for Telegram voice replies (ffmpeg), time zones.
RUN apt-get update && apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-eng poppler-utils ffmpeg tzdata ca-certificates \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production VAULT_DIR=/vault DATA_DIR=/data FORGE_JOBS_DIR=/jobs PORT=8080
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY public ./public
RUN mkdir -p /vault /data /jobs && chown -R node:node /data /jobs
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health',{headers:{'x-sentinel-token':process.env.ACCESS_TOKEN||''}}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.js"]
