# dev-browser's image: the server and its dependencies, nothing else — no browser. The browser is another
# container, a Chrome on your machine or a cloud one: BROWSER_MCP_CDP says where. The dependencies sit in
# /opt/node_modules, above the server's folder, so a checkout mounted over /opt/dev-browser (to restart on
# every edit) runs on them. Listening beyond loopback is the caller's to ask (BROWSER_MCP_HOST); the Host
# check stays.
FROM node:24-slim
LABEL org.opencontainers.image.source="https://github.com/Lowgular/dev-browser" \
      org.opencontainers.image.description="dev-browser: browser tools as an MCP server over any browser's CDP" \
      org.opencontainers.image.licenses="MIT"
WORKDIR /opt
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --silent --no-audit --no-fund
COPY *.mjs start.sh /opt/dev-browser/
WORKDIR /opt/dev-browser
EXPOSE 9333
CMD ["node", "server.mjs"]
