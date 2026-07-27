# A development image. It installs the whole workspace, dev dependencies
# included, because the processes run TypeScript straight from source. A slimmer
# production image is a later concern and would need a build stage.
FROM node:24-alpine

RUN corepack enable pnpm

WORKDIR /app

# The lockfile is copied first so the install layer is only rebuilt when
# dependencies actually change.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
# Every workspace package, or the install layer resolves an incomplete workspace and
# the caching this list exists for stops working. It happened to keep building anyway,
# because the COPY below fills in the directories the links point at, which is the kind
# of accident that works until it does not.
COPY packages/steadyq/package.json ./packages/steadyq/
COPY packages/core/package.json ./packages/core/
COPY packages/telemetry/package.json ./packages/telemetry/
COPY apps/api/package.json ./apps/api/
COPY apps/worker/package.json ./apps/worker/
COPY apps/e2e/package.json ./apps/e2e/
COPY apps/bench/package.json ./apps/bench/
COPY apps/bench-adapter/package.json ./apps/bench-adapter/
COPY apps/retention/package.json ./apps/retention/
RUN pnpm install --frozen-lockfile

COPY . .

# Overridden per service in docker-compose.yml.
CMD ["pnpm", "--filter", "@hookrelay/api", "start"]
