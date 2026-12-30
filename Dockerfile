FROM node:22-alpine
RUN apk add --no-cache docker-cli docker-cli-compose docker-cli-buildx
WORKDIR /app
COPY server.mjs stacks.mjs unraid.mjs ./
ENV PORT=8787 DATA_DIR=/data POLL_SECONDS=30
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=60s --timeout=5s CMD wget -qO- http://127.0.0.1:8787/health || exit 1
CMD ["node", "server.mjs"]
