# The cloud server's image (docs/features/cortex.md#the-image). Build it from the repo root:
#
#   docker buildx build -f apps/cortex/Dockerfile -t cortex .
#
# Everything is built on the builder's own platform and only copied into the target's, so building for arm64 on amd64
# needs no emulation: nothing may RUN in the last stage.

FROM --platform=$BUILDPLATFORM node:24-alpine AS build
WORKDIR /src
COPY . .
# The pnpm that package.json names.
RUN corepack enable && pnpm install --frozen-lockfile --ignore-scripts --filter "@repo/cortex..." --filter "@repo/web..."
RUN pnpm --filter @repo/cortex bundle && pnpm --filter @repo/web build && mkdir /data

FROM --platform=$BUILDPLATFORM node:24-alpine AS litestream
ARG TARGETARCH
# https://github.com/benbjohnson/litestream/releases, with the sums of its checksums.txt.
ARG LITESTREAM_VERSION=0.5.20
ARG LITESTREAM_SHA256_AMD64=4e1688865b0b3e064de9ca3c6b4145389c4835b05c416e584f034b9c3bf424f6
ARG LITESTREAM_SHA256_ARM64=3d6161620c67fbaa040e17a3cc829216199ecb6b0e0773d77ea93b0c75230328
WORKDIR /litestream
RUN case "$TARGETARCH" in \
    amd64) arch=x86_64 sum=$LITESTREAM_SHA256_AMD64 ;; \
    arm64) arch=arm64 sum=$LITESTREAM_SHA256_ARM64 ;; \
    *) echo "no Litestream for $TARGETARCH" >&2; exit 1 ;; \
  esac \
  && wget -q -O litestream.tar.gz \
    "https://github.com/benbjohnson/litestream/releases/download/v$LITESTREAM_VERSION/litestream-$LITESTREAM_VERSION-linux-$arch.tar.gz" \
  && echo "$sum  litestream.tar.gz" | sha256sum -c \
  && tar -xzf litestream.tar.gz litestream LICENSE

# git and ssh, for the backup to the owner's repository (docs/features/cortex.md#backup-to-a-github-repository). Alpine's
# packages for the target, unpacked here, without what the image below has already: its C library, and the packages'
# records, which would replace its own.
FROM --platform=$BUILDPLATFORM node:24-alpine AS git
ARG TARGETARCH
WORKDIR /git
RUN case "$TARGETARCH" in \
    amd64) arch=x86_64 ;; \
    arm64) arch=aarch64 ;; \
    *) echo "no git for $TARGETARCH" >&2; exit 1 ;; \
  esac \
  && apk add --no-cache --no-scripts --initdb --root /git --arch "$arch" \
    --keys-dir "/usr/share/apk/keys/$arch" --repositories-file /etc/apk/repositories \
    git openssh-client-default \
  && find usr \( -type f -o -type l \) | while read -r file; do \
    if [ -e "/$file" ] || [ -L "/$file" ]; then rm "$file"; fi; \
  done \
  && rm -rf usr/lib/apk

# The newest Node 24, so each release brings its fixes.
FROM node:24-alpine
ENV NODE_ENV=production
COPY --from=litestream /litestream/litestream /usr/local/bin/litestream
COPY --from=litestream /litestream/LICENSE /usr/share/licenses/litestream/LICENSE
COPY --from=git /git/usr /usr
COPY LICENSE NOTICE /app/
COPY --from=build /src/apps/cortex/dist /app
# Where the server looks for the web app (builtWeb in apps/server/src/config.ts).
COPY --from=build /src/apps/web/dist /app/web
# Where the volume goes (DATA_DIR in src/hosting.ts). No VOLUME: Railway doesn't build a Dockerfile that has one, and
# the data of an unnamed volume is as good as lost.
COPY --from=build --chown=node:node /data /data
EXPOSE 4319
# Starts as root to take over the volume, then runs as `node` (src/entrypoint.ts).
HEALTHCHECK --start-period=60s CMD ["node", "/app/entrypoint.mjs", "health"]
ENTRYPOINT ["node", "/app/entrypoint.mjs"]
