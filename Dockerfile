FROM node:22-alpine@sha256:0e1754758c2df4cfa3e68d59e2e1b7374bb7fd9ea6328eaaacf15cc934af8202
RUN apk upgrade --no-cache busybox busybox-binsh libcrypto3 libssl3 ssl_client

WORKDIR /app
COPY package.json server.mjs ./
COPY lib ./lib
COPY html ./html

# The dependency-free runtime only needs Node.js; omit npm and its bundled packages.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

RUN mkdir -p /data && chown node:node /data

ENV HOST=0.0.0.0
ENV PORT=8080
ENV STATION_HISTORY_FILE=/data/stations.json
ENV STATION_HISTORY_TTL_MS=2592000000
EXPOSE 8080

VOLUME ["/data"]

USER node
CMD ["node", "server.mjs"]
