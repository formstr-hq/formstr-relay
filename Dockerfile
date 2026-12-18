ARG PNPM_VERSION=10.33.0

FROM node:24-alpine AS build

ARG PNPM_VERSION

WORKDIR /build

COPY ["package.json", "pnpm-lock.yaml", "./"]
# patchedDependencies: pnpm hashes the patch files during install, so they must
# be present before it runs.
COPY patches ./patches

RUN corepack enable && corepack prepare pnpm@$PNPM_VERSION --activate && pnpm install --frozen-lockfile --silent

COPY . .

RUN pnpm build

FROM node:24-alpine

ARG PNPM_VERSION

LABEL org.opencontainers.image.title="Nostream"
LABEL org.opencontainers.image.source=https://github.com/cameri/nostream
LABEL org.opencontainers.image.description="nostream"
LABEL org.opencontainers.image.authors="Ricardo Arturo Cabral Mejía"
LABEL org.opencontainers.image.licenses=MIT

WORKDIR /app
RUN apk add --no-cache --update git

ADD resources /app/resources

# Formstr production overrides committed in deploy/nostream-staging. Bake them
# into the image so the deployer does not need to carry override files in its
# env bundle. The staging settings/landing are layered over the repo-root
# resources so admin/invoice pages remain in the image.
RUN mkdir -p /home/node/.nostr && chown node:node /home/node/.nostr
COPY --chown=node:node deploy/nostream-staging/settings.yaml /home/node/.nostr/settings.yaml
COPY deploy/nostream-staging/resources/index.html /app/resources/index.html
COPY deploy/nostream-staging/resources/css/ /app/resources/css/

COPY --from=build /build/dist .
COPY --from=build /build/package.json /build/pnpm-lock.yaml ./
COPY --from=build /build/patches ./patches
COPY --from=build /build/migrations ./migrations
COPY --from=build /build/knexfile.js ./knexfile.js

RUN corepack enable && corepack prepare pnpm@$PNPM_VERSION --activate && pnpm install --prod --frozen-lockfile --silent

USER node:node

CMD ["node", "src/index.js"]

