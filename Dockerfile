FROM node:22-trixie-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22-trixie-slim
# Cache mounts keep apt's downloads out of the image.
RUN --mount=type=cache,target=/var/lib/apt/lists,sharing=locked --mount=type=cache,target=/var/cache/apt,sharing=locked \
  apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git python3 python3-venv
RUN python3 -m venv /opt/graphify \
  && /opt/graphify/bin/pip install --no-cache-dir graphifyy==0.9.138
WORKDIR /app
ENV NODE_ENV=production \
  GRAPHIFY_BIN=/opt/graphify/bin/graphify \
  GRAPH_DOCKET_DATA_DIR=/data \
  REPOS_FILE=/config/repos.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/build/src ./build/src
COPY package.json ./
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 8080
CMD ["node", "build/src/server.js"]
