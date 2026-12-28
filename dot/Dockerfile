FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && mkdir data && chown node:node data
COPY src ./src
USER node
ENV HOST=0.0.0.0 PORT=8787 STATE_DIR=/app/data
EXPOSE 8787
CMD ["node", "src/index.mjs"]
