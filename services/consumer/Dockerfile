FROM node:22.23.4-bookworm-slim
WORKDIR /app
COPY . .
RUN HUSKY=0 npm ci --no-audit --no-fund
CMD ["node", "--import", "tsx", "services/consumer/src/main.ts", "--db", "/data/consumer.db"]
