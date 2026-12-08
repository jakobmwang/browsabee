FROM node:22-slim
WORKDIR /app

# The browser libraries in their own layer: rebuilt only when vendor.json or the script changes.
COPY vendor.json ./
COPY scripts/fetch-vendor.mjs scripts/
RUN node scripts/fetch-vendor.mjs

# web/vendor is in .dockerignore, so this adds to /app/web and keeps /app/web/vendor.
COPY server/ server/
COPY web/ web/

# The files stay owned by root (readable by all); the server runs as node and only reads them.
USER node
ENV HOST=0.0.0.0 PORT=8080
EXPOSE 8080
CMD ["node", "server/serve.mjs"]
