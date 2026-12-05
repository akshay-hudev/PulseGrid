# syntax=docker/dockerfile:1
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS build
COPY tsconfig.json tsconfig.build.json prisma7.config.ts ./
COPY prisma ./prisma
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine AS runner
ENV NODE_ENV=production
WORKDIR /app
RUN addgroup --system --gid 1001 nodejs && adduser --system --uid 1001 --ingroup nodejs pulsegrid
COPY --from=build --chown=pulsegrid:nodejs /app/node_modules ./node_modules
COPY --from=build --chown=pulsegrid:nodejs /app/dist ./dist
COPY --chown=pulsegrid:nodejs package.json prisma7.config.ts ./
COPY --chown=pulsegrid:nodejs prisma ./prisma
USER pulsegrid
EXPOSE 4000
# PROCESS_ROLES decides what this container runs (api, worker, reconciler).
CMD ["node", "dist/runtime/main.js"]
