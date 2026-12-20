FROM node:25-bookworm-slim@sha256:81db02c4b671288a03915da9534dbd54f96d0e7c24d80ccc54f5b36b2e684370 AS base
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

FROM base AS dependencies
COPY package.json package-lock.json ./
RUN npm ci

FROM dependencies AS builder
COPY . .
RUN NEXT_STANDALONE=1 npm run build \
  && if [ -d public ]; then cp -R public .next/standalone/; fi

FROM dependencies AS maintenance-build
COPY lib ./lib
COPY scripts/renormalize.ts ./scripts/
RUN npx esbuild scripts/renormalize.ts --bundle --platform=node --format=esm --packages=external --outfile=scripts/renormalize.mjs \
  && npm prune --omit=dev

FROM base AS maintenance
ENV NODE_ENV=production
COPY --from=maintenance-build --chown=node:node /app/package.json ./
COPY --from=maintenance-build --chown=node:node /app/node_modules ./node_modules
COPY --from=maintenance-build --chown=node:node /app/scripts/renormalize.mjs ./scripts/
RUN mkdir -p /app/.data && chown node:node /app/.data
USER node
CMD ["npm", "run", "renormalize"]

FROM base AS runtime
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0
COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=builder --chown=node:node /app/.next/static ./.next/static
RUN mkdir -p /app/.data && chown node:node /app/.data
USER node
EXPOSE 3000
CMD ["node", "server.js"]
