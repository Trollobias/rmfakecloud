FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json* bun.lock* ./
COPY ui/package.json ./ui/
RUN npm install --ignore-scripts

COPY . .
RUN npm --workspace=ui run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV DATA_DIR=/data

RUN addgroup -S appgroup && adduser -S appuser -G appgroup \
  && mkdir -p /data/state /data/files /data/tmp \
  && chown -R appuser:appgroup /data

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/server.ts ./
COPY --from=builder /app/server ./server
COPY --from=builder /app/chrome-extension ./chrome-extension
COPY --from=builder /app/ui/package.json ./ui/package.json
COPY --from=builder /app/ui/dist ./ui/dist

VOLUME ["/data"]
USER appuser
EXPOSE 3000

CMD ["./node_modules/.bin/tsx", "server.ts"]
