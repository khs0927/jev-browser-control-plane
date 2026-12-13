FROM node:22-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates python3 && rm -rf /var/lib/apt/lists/*
RUN npm install -g bun@1.4.5
WORKDIR /opt/gstack
RUN git init && git remote add origin https://github.com/garrytan/gstack.git && git fetch --depth=1 origin f14f19666c6209291571bdb62e6dc53418a50922 && git checkout --detach FETCH_HEAD && test "$(git rev-parse HEAD)" = "f14f19666c6209291571bdb62e6dc53418a50922"
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers
RUN bun install --frozen-lockfile && bunx playwright install --with-deps chromium
RUN mkdir -p /opt/probe /home/node/.gstack && chown -R node:node /opt/gstack /opt/pw-browsers /opt/probe /home/node/.gstack
COPY --chown=node:node probe.mjs /opt/probe/probe.mjs
RUN node --check /opt/probe/probe.mjs
USER node
ENV HOME=/home/node BROWSE_PUBLIC_ONLY=1 BROWSE_IDLE_TIMEOUT=300000 BROWSE_START_TIMEOUT=45000 BROWSE_STATE_FILE=/home/node/.gstack/browse.json BROWSE_PROJECT_DIR=/opt/probe
WORKDIR /opt/gstack
CMD ["node","/opt/probe/probe.mjs"]
