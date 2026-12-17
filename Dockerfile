# One image for every process. The command selects the role:
#   all      web app and worker
#   web      web app and API (port 8000)
#   login    optional passkey and OpenID Connect service (port 8000)
#   native-keys  generate the secrets of a new passkey issuer and exit
#   worker   jobs, the schedule and the reads from connected apps
#   migrate  apply database migrations (taking over a database of the Django version), then exit
#   cli      operator commands, e.g. `cli settings list` (apps/server/src/cli.ts); also on the PATH

FROM node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS base
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/

FROM base AS deps
RUN npm ci --no-audit --no-fund

FROM deps AS build
COPY . .
RUN npm run build
# Release builds upload the source maps of the server and the web app to
# Sentry, which finds them by the debug IDs the build wrote into the bundles
# (scripts/inject-debug-ids.mjs). Without the token, nothing is uploaded.
ARG SENTRY_ORG=""
ARG SENTRY_PROJECT=""
RUN --mount=type=secret,id=sentry_auth_token,env=SENTRY_AUTH_TOKEN \
    if [ -n "$SENTRY_AUTH_TOKEN" ]; then \
      export SENTRY_CLI_NO_TELEMETRY=1 SENTRY_CLI_NO_UPDATE_CHECK=1 \
      && node_modules/.bin/sentry sourcemap upload apps/server/dist \
      && node_modules/.bin/sentry sourcemap upload apps/web/dist; \
    fi
# The web app's source maps would be public under /assets: they stay out of
# the image. The server's are never served.
RUN find apps/web/dist -name '*.map' -delete
# The image's files are readable for every user, also when the checkout is
# not. Here and not with COPY --chmod=u=rwX,go=rX: an older BuildKit (seen with
# 0.20) takes the x from subdirectories, and only root can open them then.
RUN chmod -R u=rwX,go=rX THIRD_PARTY_NOTICES package.json apps/server/package.json \
    apps/server/dist apps/server/drizzle apps/web/dist scripts/native-keys.mjs

FROM base AS prod-deps
# Optional packages here are build and test tools that libraries name as
# optional peers (vitest, drizzle-kit, esbuild): the server needs none of them.
RUN npm ci --omit=dev --omit=optional --workspace @iam/server --include-workspace-root=false --no-audit --no-fund

FROM node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS runtime
# The user of the Django version (uid 10001), which compose.yaml's backup
# agent runs as too.
RUN groupadd --gid 10001 iam && useradd --uid 10001 --gid iam --no-create-home --shell /usr/sbin/nologin iam
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8000 \
    WORKER_ALIVE_FILE=/tmp/iam-worker-alive
WORKDIR /app
# The app's files belong to root: the app reads them and cannot change its own
# code.
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/THIRD_PARTY_NOTICES ./THIRD_PARTY_NOTICES
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/apps/server/package.json ./apps/server/package.json
COPY --from=build /app/apps/server/dist ./apps/server/dist
COPY --from=build /app/apps/server/drizzle ./apps/server/drizzle
COPY --from=build /app/apps/web/dist ./apps/web/dist
COPY --chmod=u=rwX,go=rX bundled ./bundled
COPY --from=build /app/scripts/native-keys.mjs ./scripts/native-keys.mjs
COPY --chmod=755 docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
COPY --chmod=755 docker-cli.sh /usr/local/bin/cli
# A server that the updater moves from the Django version (0.2) still has its
# compose.yaml, which runs `python manage.py ...` and Python health checks.
COPY --chmod=755 docker-django-compat.sh /usr/local/bin/python
# The release workflow sets the version; images built from source have none.
ARG APP_VERSION=""
ENV APP_VERSION=${APP_VERSION}
USER iam
EXPOSE 8000
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["web"]
