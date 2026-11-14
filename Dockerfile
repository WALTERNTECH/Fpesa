# Fpesa — one image, any host that runs a container.
#
# Written after Render suspended every service for billing and took the platform
# offline. The lesson is not "Render was the wrong choice" but "the deployment
# should not have been describable only in one provider's dashboard". This image
# runs the same on Railway, Fly, Koyeb, Cloud Run or a plain VPS, so the next
# move is a change of host rather than a migration.
#
# What it must provide, and why Vercel and other serverless hosts cannot:
#   - a process that never stops: the price engine ticks four times a second
#   - WebSocket connections held open for the live feed
#   - a setTimeout per open position, waiting to settle it
#
# APP_MODE selects which of the three bundles is served from the one image —
# trader, admin console, or sandbox — so all three deploy from this file.

# ---------------------------------------------------------------- build
# Node 22 to match what Render ran, pinned rather than floating: a silent major
# bump is exactly the kind of thing that breaks a build at the worst moment.
FROM node:22-slim AS build

WORKDIR /app

# Manifests first, so a dependency layer is only rebuilt when a manifest moves.
# Each package installs separately — this is not an npm workspace.
COPY package.json ./
COPY server/package*.json        server/
COPY client/package*.json        client/
COPY client-admin/package*.json  client-admin/
COPY client-sandbox/package*.json client-sandbox/

# --include=dev is required even here: TypeScript, Vite and the React types all
# live in devDependencies, and a production NODE_ENV would skip every one.
RUN npm --prefix server        ci --include=dev \
 && npm --prefix client        ci --include=dev \
 && npm --prefix client-admin  ci --include=dev \
 && npm --prefix client-sandbox ci --include=dev

COPY . .

# All three clients are built regardless of mode, because one image serves any
# of them and APP_MODE is a runtime decision, not a build-time one.
RUN npm --prefix client        run build \
 && npm --prefix client-admin  run build \
 && npm --prefix client-sandbox run build \
 && npm --prefix server        run build

# ---------------------------------------------------------------- runtime
FROM node:22-slim AS runtime

ENV NODE_ENV=production
WORKDIR /app

# Production dependencies only. The compiled server and the built client bundles
# come across from the build stage, so none of the toolchain ships.
COPY server/package*.json server/
RUN npm --prefix server ci --omit=dev && npm cache clean --force

COPY --from=build /app/package.json          ./package.json
COPY --from=build /app/server/dist           ./server/dist
COPY --from=build /app/client/dist           ./client/dist
COPY --from=build /app/client-admin/dist     ./client-admin/dist
COPY --from=build /app/client-sandbox/dist   ./client-sandbox/dist

# Drop root. The process serves the public internet and needs nothing beyond
# reading its own files.
USER node

# Overridden by every host that injects its own PORT; env.ts already reads it.
ENV PORT=10000
EXPOSE 10000

# Straight to node, not through npm. npm would sit in the middle as PID 1 and
# swallow SIGTERM, and the shutdown handler is what settles in-flight work and
# closes sockets cleanly on a redeploy.
CMD ["node", "server/dist/index.js"]
