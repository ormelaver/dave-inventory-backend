# One image for all four processes. Compose picks the command.

FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
# Stack traces in the logs name the TypeScript file and line.
ENV NODE_OPTIONS=--enable-source-maps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
# The SQL migrations, read by `dist/apps/migrate.js`.
COPY drizzle ./drizzle
USER node
CMD ["node", "dist/apps/worker.main.js"]
