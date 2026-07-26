# A development image. It installs the whole workspace, dev dependencies
# included, because the processes run TypeScript straight from source. A slimmer
# production image is a later concern and would need a build stage.
FROM node:24-alpine

RUN corepack enable pnpm

WORKDIR /app

# The lockfile is copied first so the install layer is only rebuilt when
# dependencies actually change.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/steadyq/package.json ./packages/steadyq/
COPY packages/core/package.json ./packages/core/
COPY apps/api/package.json ./apps/api/
COPY apps/worker/package.json ./apps/worker/
COPY apps/e2e/package.json ./apps/e2e/
RUN pnpm install --frozen-lockfile

COPY . .

# Overridden per service in docker-compose.yml.
CMD ["pnpm", "--filter", "@hookrelay/api", "start"]
