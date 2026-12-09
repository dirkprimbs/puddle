# Puddle board server for Cloud Run. Built from the repo root because the
# server imports shared/ (wire format, word lists). Node runs the .ts files
# directly (type stripping), so there is no build step.
FROM node:26-slim
ENV NODE_ENV=production
WORKDIR /app
COPY server/package.json server/package-lock.json server/
RUN cd server && npm ci --omit=dev && npm cache clean --force
COPY shared shared
COPY server/src server/src
WORKDIR /app/server
USER node
CMD ["node", "src/server.ts"]
