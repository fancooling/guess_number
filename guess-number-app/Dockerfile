# Stage 1: Build NestJS backend
FROM node:22-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --legacy-peer-deps

COPY nest-cli.json tsconfig.json tsconfig.server.json ./
COPY src/server ./src/server
COPY src/common ./src/common

RUN npm run build:server

# Stage 2: Production runtime
FROM node:22-alpine
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --legacy-peer-deps

COPY --from=build /app/dist/server ./dist/server

EXPOSE 8080
CMD ["node", "dist/server/server/main.js"]
