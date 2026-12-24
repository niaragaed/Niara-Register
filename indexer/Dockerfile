# Indexer image. Railway builds it (Root Directory /indexer).
#
# Node is the container's main process: `npm start` puts npm and `sh -c` in
# front of it, and they keep SIGTERM from reaching Node, so shutdown.ts never
# frees the lease or flushes the CU counter. test/container.test.ts checks CMD
# and the list of copied files. A Start Command in the Railway settings would
# override CMD: keep it empty.
# Version and digest: how to repin and upgrade is in README.md, "Node version".
FROM node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

ENV NODE_ENV=production
WORKDIR /app

# esbuild (used by tsx) runs from its platform package, so it needs no install script.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

# Every top-level module is loaded by index.ts; tsx reads tsconfig.json.
COPY tsconfig.json *.ts ./
# Read from disk by wallet-idl.ts and wallet-guard.ts.
COPY vendor/niara-wallet ./vendor/niara-wallet

USER node

CMD ["node", "--import", "tsx", "index.ts"]
