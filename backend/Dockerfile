FROM node:26.15.1-bookworm-slim AS base
WORKDIR /app
COPY package*.json ./

FROM base AS build
RUN npm ci
COPY tsconfig*.json ./
COPY src ./src
RUN npm run build

FROM base AS production-deps
RUN npm ci --omit=dev

FROM node:26.15.1-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=production-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
USER node
EXPOSE 3000
CMD ["node", "dist/server.js"]
