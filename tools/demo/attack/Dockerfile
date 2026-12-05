# One image for the attack demo's containers: the victims run our installer
# (tools/demo/scripts/get.ts); the artifact store and the attacker run the
# small servers next to this file. Build from the repo root.
FROM node:22.23.4-bookworm-slim
WORKDIR /app
COPY . .
RUN HUSKY=0 npm ci --no-audit --no-fund
USER node
CMD ["node", "--version"]
