# fulfillment has no Dockerfile of its own; Verilizer builds it with this one (context: services/fulfillment).
FROM node:22-alpine
ENV NODE_ENV=production NO_UPDATE_NOTIFIER=1 NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY worker.js ./
USER node
CMD ["node", "worker.js"]
