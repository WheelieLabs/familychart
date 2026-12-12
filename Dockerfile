FROM node:24-slim AS deps
WORKDIR /app
RUN --mount=type=cache,id=apt-cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,id=apt-lists,target=/var/lib/apt/lists,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends python3 make g++
COPY package.json package-lock.json ./
RUN --mount=type=cache,id=npm,target=/root/.npm \
    npm ci --legacy-peer-deps --prefer-offline

FROM node:24-slim AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXTAUTH_SECRET=build-placeholder
ENV DB_PATH=/data/familychart.db
RUN --mount=type=cache,id=next-build,target=/app/.next/cache \
    npm run build
RUN npx esbuild@0.25 scripts/fc-db-convert-cli.ts \
    --bundle --platform=node --format=cjs \
    --external:better-sqlite3-multiple-ciphers \
    --outfile=fc-db-convert.cjs
RUN npx esbuild@0.25 scripts/fc-create-admin-cli.ts \
    --bundle --platform=node --format=cjs \
    --external:better-sqlite3-multiple-ciphers \
    --outfile=fc-create-admin.cjs
RUN for cmd in backup integrity-check; do \
      npx esbuild@0.25 scripts/fc-$cmd-cli.ts \
        --bundle --platform=node --format=cjs \
        --external:better-sqlite3-multiple-ciphers \
        '--banner:js=#!/usr/bin/env node' \
        --outfile=fc-$cmd || exit 1; \
    done

FROM node:24-slim AS runner
LABEL org.wheelielabs.manifest='{"schemaVersion":1,"appType":"familychart","port":3000,"healthPath":"/api/health","liveStatuses":[200,503],"dataMounts":[{"source":"data","target":"/app/data"}],"database":{"file":"familychart.db","kind":"sqlcipher","integrityCheck":["/app/fc-integrity-check"]},"tools":{"createAdmin":["/app/fc-create-admin.cjs"],"convertEncryption":["/app/fc-db-convert.cjs"]},"settings":{"instanceName":"INSTANCE_SUBDOMAIN","publicUrl":"NEXTAUTH_URL","hostId":"HOST_ID","trustProxyDepth":"TRUST_PROXY_DEPTH","encryptionMode":"FC_ENCRYPTION_MODE","databaseKey":{"key":"FC_DB_KEY","wrappedKey":"DB_WRAPPED_KEY","token":"DB_KS_TOKEN","customerId":"DB_KS_CUSTOMER_ID","url":"DB_KEY_SERVER_URL"},"fileKey":{"key":"FC_FILE_KEY","wrappedKey":"FILE_WRAPPED_KEY"},"mailRelay":{"address":"FC_MAIL_RELAY_ADDRESS","token":"FC_MAIL_RELAY_TOKEN"}},"secrets":[{"name":"session","kind":"token","variable":"NEXTAUTH_SECRET"},{"name":"web-push","kind":"vapid","publicVariable":"VAPID_PUBLIC_KEY","privateVariable":"VAPID_PRIVATE_KEY"}],"mailRelay":true,"irreversibleMigration":false,"backupCommand":["/app/fc-backup"]}'
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public
COPY --from=builder --chmod=0755 /app/fc-db-convert.cjs ./fc-db-convert.cjs
COPY --from=builder --chmod=0755 /app/fc-create-admin.cjs ./fc-create-admin.cjs
COPY --from=builder --chmod=0755 /app/fc-backup ./fc-backup
COPY --from=builder --chmod=0755 /app/fc-integrity-check ./fc-integrity-check
RUN mkdir -p /data
EXPOSE 3000
CMD ["node", "server.js"]
