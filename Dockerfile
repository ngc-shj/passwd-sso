# Stage 1: Install dependencies
# Pin base image to digest for reproducible builds (update with: docker pull node:24-alpine)
FROM node:24-alpine@sha256:a0b9bf06e4e6193cf7a0f58816cc935ff8c2a908f81e6f1a95432d679c54fbfd AS deps
# deps/builder are intermediate — only the runner stage ships. Patching here
# would be discarded. apk upgrade only happens in the runner stage.
RUN apk add --no-cache libc6-compat
WORKDIR /app
# `.npmrc` carries `legacy-peer-deps=true` so the next-auth@beta peerOptional
# on @simplewebauthn/browser@^9 does not block our v11 direct dep (the
# v9-pinned next-auth WebAuthn code paths are blocked at static-check time —
# see scripts/pre-pr.sh `no-authjs-builtin-webauthn-provider`). Without
# copying this file, `npm ci` inside the build fails with ERESOLVE.
COPY package.json package-lock.json .npmrc ./
RUN npm ci --ignore-scripts
# Generate the Prisma client so docker-compose worker services that use
# `target: deps` can resolve `.prisma/client/default` at runtime. The builder
# stage regenerates this for the production image — the duplication is OK
# because builder copies node_modules from deps then overwrites .prisma/.
# DATABASE_URL is required by prisma.config.ts but no DB connection is opened.
ARG DATABASE_URL=postgresql://build:build@localhost:5432/passwd_sso
COPY prisma ./prisma
COPY prisma.config.ts ./prisma.config.ts
RUN DATABASE_URL="$DATABASE_URL" npx prisma generate

# Stage 1b: Dedicated Prisma CLI install (isolated closure).
# The runner needs the Prisma CLI (the `migrate` compose service runs
# `npx prisma migrate deploy`), but installing it in the runner re-resolves the
# WHOLE app dependency tree and fails ERESOLVE on @hookform/resolvers ⇄ valibot
# — and cherry-picking prisma's deep transitive deps (effect, mysql2, postgres,
# @prisma/*) out of the app node_modules is fragile. Instead resolve prisma's
# OWN closure in isolation here (with .npmrc → legacy-peer-deps), pinned to the
# lockfile version, and COPY the self-contained tree into the runner.
FROM node:24-alpine@sha256:a0b9bf06e4e6193cf7a0f58816cc935ff8c2a908f81e6f1a95432d679c54fbfd AS prisma-cli
WORKDIR /prisma-cli
COPY .npmrc ./
# PRISMA_VER is kept in lockstep with package-lock.json by
# scripts/checks/check-dockerfile-prisma-pin.
# FMW_VER: prisma pulls find-my-way (via @prisma/dev) and 9.6.0 carries
# CVE-2026-47219 (HTTP/2 DDoS). DMT_VER: prisma pulls deepmerge-ts (via
# @prisma/config, pinned there to an exact 7.1.5) and 7.1.5 carries
# CVE-2026-40345 (stack exhaustion on recursive object graphs). MYSQL2_VER:
# prisma pulls mysql2 for its MySQL connector and <3.22.0 carries
# GHSA-3f6p-5ww8-9rcr (auth-plugin downgrade to mysql_clear_password leaks the
# password), and <=3.23.0 carries GHSA-rgwj-5xj2-c3m3 (unbounded zlib inflate in
# the compressed protocol handler). EFFECT_VER: prisma pulls effect (via
# @prisma/config) and <=3.22.0 carries CVE-2026-121707 / GHSA-7589-6fvf-x4pw
# (ReDoS in Schema.TemplateLiteral). We deploy against PostgreSQL, so the
# connector is never invoked —
# the pin is here because the copy still SHIPS in the runner and Trivy scans
# what ships, not what runs. This stage is an ISOLATED `npm init` tree, so the
# repo's package.json `overrides` do NOT apply here — the override has to be
# written into this stage's own package.json before installing, or the
# vulnerable copy ships in the runner via the COPY below and Trivy flags it.
RUN PRISMA_VER=7.10.1 && \
    FMW_VER=9.7.0 && \
    DMT_VER=8.0.0 && \
    MYSQL2_VER=3.23.1 && \
    EFFECT_VER=3.22.1 && \
    npm init -y >/dev/null 2>&1 && \
    node -e "const f='package.json',p=require('/prisma-cli/'+f);p.overrides={...p.overrides,'find-my-way':'^${FMW_VER}','deepmerge-ts':'^${DMT_VER}','mysql2':'^${MYSQL2_VER}','effect':'^${EFFECT_VER}'};require('fs').writeFileSync(f,JSON.stringify(p,null,2))" && \
    npm install "prisma@${PRISMA_VER}" --ignore-scripts --loglevel=error && \
    node -e "const v=require('/prisma-cli/node_modules/prisma/package.json').version;if(v!=='${PRISMA_VER}'){console.error('prisma pin failed: got '+v+', expected ${PRISMA_VER}');process.exit(1)}" && \
    node -e "const v=require('/prisma-cli/node_modules/effect/package.json').version,c=v.split('.').map(Number),m='${EFFECT_VER}'.split('.').map(Number);for(let i=0;i<m.length;i++){const a=c[i]||0;if(a>m[i])break;if(a<m[i]){console.error('effect still '+v);process.exit(1)}}" && \
    node -e "const v=require('/prisma-cli/node_modules/find-my-way/package.json').version,c=v.split('.').map(Number),m='${FMW_VER}'.split('.').map(Number);for(let i=0;i<m.length;i++){const a=c[i]||0;if(a>m[i])break;if(a<m[i]){console.error('find-my-way still '+v);process.exit(1)}}" && \
    node -e "const v=require('/prisma-cli/node_modules/deepmerge-ts/package.json').version,c=v.split('.').map(Number),m='${DMT_VER}'.split('.').map(Number);for(let i=0;i<m.length;i++){const a=c[i]||0;if(a>m[i])break;if(a<m[i]){console.error('deepmerge-ts still '+v);process.exit(1)}}" && \
    node -e "const v=require('/prisma-cli/node_modules/mysql2/package.json').version,c=v.split('.').map(Number),m='${MYSQL2_VER}'.split('.').map(Number);for(let i=0;i<m.length;i++){const a=c[i]||0;if(a>m[i])break;if(a<m[i]){console.error('mysql2 still '+v);process.exit(1)}}" && \
    node node_modules/prisma/build/index.js --version >/dev/null

# Stage 2: Build the application
FROM node:24-alpine@sha256:a0b9bf06e4e6193cf7a0f58816cc935ff8c2a908f81e6f1a95432d679c54fbfd AS builder
WORKDIR /app
# DATABASE_URL is needed only for `prisma generate` to satisfy env("DATABASE_URL")
# in prisma.config.ts — no actual DB connection is opened at build time. A dummy
# default keeps standalone `docker build` working, and callers can override via
# `--build-arg`. We intentionally do NOT persist it as ENV to avoid leaking any
# overridden value into `docker history` / image metadata, and to keep it out
# of later RUN layers.
ARG DATABASE_URL=postgresql://build:build@localhost:5432/passwd_sso
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# Apply the checked-in dependency patches. This has to happen HERE and not in
# `deps`: `deps` only copies package.json / package-lock.json / .npmrc, so
# `patches/` does not exist there and patch-package would apply nothing and
# exit 0 — the shipped image would carry unpatched code while the build
# reported success. This is also the last point before `next build` bundles
# node_modules into .next/static, which is what the runner actually ships.
#
# `npm ci --ignore-scripts` above is deliberate (supply-chain: no dependency
# install scripts run) and it suppresses the root project's own `postinstall`
# too, which is why this explicit step exists instead of relying on the hook.
# Do not drop --ignore-scripts to make the hook fire.
#
# Invoked from node_modules/.bin, not through `npx`: npx silently falls back to
# a registry fetch when the binary is absent, which would turn the step that
# authorises the shipped image into an unpinned network download. Every other
# tool in this file is probed the same way.
RUN test -d patches && [ -n "$(ls -A patches)" ] \
      || { echo "SONNER_PATCHES_DIR_EMPTY: patches/ missing or empty in the builder stage"; exit 1; }
RUN test -x node_modules/.bin/patch-package \
      || { echo "SONNER_PATCH_TOOL_MISSING: node_modules/.bin/patch-package not executable"; exit 1; }
RUN node_modules/.bin/patch-package --error-on-fail
# Pin the resolved version beside the patch. `--error-on-fail` only fires when
# a hunk fails to APPLY; a sonner release that leaves __insertCSS's context
# untouched would apply cleanly and ship unnoticed.
# Read the manifest by PATH, not by package specifier: sonner's `exports` map
# lists only "." and "./dist/styles.css", so `require('sonner/package.json')`
# throws ERR_PACKAGE_PATH_NOT_EXPORTED. A relative path bypasses the exports
# field, which is why the specifier form passed a local check and failed here.
RUN node -e "const v=JSON.parse(require('fs').readFileSync('node_modules/sonner/package.json','utf8')).version; if (v !== '2.0.8') { console.error('SONNER_VERSION_DRIFT: expected 2.0.8, got '+v); process.exit(1) }"
RUN DATABASE_URL="$DATABASE_URL" npx prisma generate
RUN npx next build
# Verify the patch reached the artifact the runner ships. The subject is the
# emitted client chunk, NOT node_modules/sonner: sonner is bundled rather than
# traced, so `.next/standalone/node_modules` contains no copy of it and a grep
# there would resolve to "subject missing" on every build.
#
# Two-step on purpose: prove sonner is in the bundle at all FIRST, so "sonner
# was tree-shaken out" cannot be spelled the same as "the patch is absent".
#
# The marker is 'sonner-csp-nonce-patch', a string literal that ONLY the patch
# emits. The obvious marker — the `meta[name="csp-nonce"]` selector — is not
# unique: the app's own src/lib/ui/csp-nonce.ts compiles the identical text, so
# a grep for it is green whether or not the patch applied. Measured on a real
# build: 3 chunks carried that selector, 2 carried sonner. Scoping the grep per
# sonner chunk shrank the window but did not close it, because which chunk a
# module lands in is a bundler decision nothing here pins.
#
# Still per chunk, and still two steps: "sonner was tree-shaken out" must not be
# spelled the same as "the patch is missing".
RUN set -e; \
    chunks=$(grep -rlF 'data-sonner-toaster' .next/static/chunks) || true; \
    [ -n "$chunks" ] \
      || { echo "SONNER_PATCH_UNVERIFIABLE: sonner not found in .next/static/chunks — bundle layout changed"; exit 1; }; \
    for f in $chunks; do \
      grep -qF 'sonner-csp-nonce-patch' "$f" \
        || { echo "SONNER_PATCH_MARKER_ABSENT: $f carries sonner but not the CSP-nonce patch"; exit 1; }; \
    done
RUN npx esbuild scripts/audit-outbox-worker.ts \
      --bundle --platform=node --target=node24 \
      --outfile=dist/audit-outbox-worker.js \
      --external:pg --external:@prisma/client --external:@prisma/adapter-pg \
      --tsconfig=tsconfig.json \
      --alias:@=./src
RUN npx esbuild scripts/retention-gc-worker.ts \
      --bundle --platform=node --target=node24 \
      --outfile=dist/retention-gc-worker.js \
      --external:pg --external:@prisma/client --external:@prisma/adapter-pg \
      --tsconfig=tsconfig.json \
      --alias:@=./src
# @aws-sdk/client-s3 is deliberately NOT external: the runner stage ships no
# copy of it, so the S3 destination works only because esbuild inlines it.
RUN npx esbuild scripts/audit-anchor-publisher.ts \
      --bundle --platform=node --target=node24 \
      --outfile=dist/audit-anchor-publisher.js \
      --external:pg --external:@prisma/client --external:@prisma/adapter-pg \
      --tsconfig=tsconfig.json \
      --alias:@=./src
RUN npx esbuild scripts/audit-chain-verify-worker.ts \
      --bundle --platform=node --target=node24 \
      --outfile=dist/audit-chain-verify-worker.js \
      --external:pg --external:@prisma/client --external:@prisma/adapter-pg \
      --tsconfig=tsconfig.json \
      --alias:@=./src

# Stage 3: Production image
FROM node:24-alpine@sha256:a0b9bf06e4e6193cf7a0f58816cc935ff8c2a908f81e6f1a95432d679c54fbfd AS runner
WORKDIR /app
RUN apk upgrade --no-cache zlib libcrypto3 libssl3 musl musl-utils busybox busybox-binsh ssl_client

ENV NODE_ENV=production

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs

COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/prisma.config.ts ./prisma.config.ts
# .prisma (generated client) is COPYed AFTER the prisma-cli node_modules below,
# so the generated client always wins over the CLI stage's tree.
COPY --from=builder /app/node_modules/dotenv ./node_modules/dotenv

# Upgrade npm and patch npm-bundled CVE deps in a single layer.
# NPM_VER=11.16.0 matches the npm bundled with node:24-alpine (24.18.0) and the
# release.yml PUBLISH_NPM_VERSION pin — the `npm install -g` is a no-op version-lock,
# not a real upgrade, so a future base-image bump that ships a different npm is
# caught by the post-patch `npm -v` assertion.
# - npm 11.16.0: drops bundled cross-spawn entirely and ships glob 13.x /
#   minimatch 10.x, closing CVE-2024-21538, CVE-2025-64756,
#   CVE-2026-26996/27903/27904.
# - tar >=7.5.21: closes CVE-2026-31802 (fixed 7.5.11), CVE-2026-59874
#   (malformed tar-header DoS, fixed 7.5.18), CVE-2026-59873 (gzip-bomb DoS,
#   fixed 7.5.19) and CVE-2026-73566 (long-path DoS, affects <= 7.5.20, fixed
#   7.5.21). The 2026-12 tar advisories are fixed only in tar 8, a rewritten
#   API no npm release bundles yet; they are listed in .trivyignore. Do not
#   raise this pin to 7.5.22-7.5.24: those close one of them (CVE-2026-140242)
#   but fall inside four more (>= 7.5.22, < 8.0.0).
#   npm 11.16.0 ships tar 7.5.15 under its own node_modules, so the
#   patch block below force-upgrades it. Note the pin has to move for each new
#   advisory: the block installs an exact version, so a CVE against the pinned
#   version is not covered by "we already patch tar".
# - picomatch >=4.0.4: closes CVE-2026-33671. npm 11.16.0 already bundles 4.0.4
#   (nested under tinyglobby), so the patch is a no-op skip — kept as a
#   fail-closed tripwire in case a future npm regresses it.
# - sigstore >=4.1.1: closes CVE-2026-48815 (certificateOIDs verification
#   constraints silently dropped). npm 11.16.0 already bundles 4.1.1, so the
#   patch is a no-op skip — kept as a fail-closed tripwire.
# - undici >=6.28.0: closes CVE-2026-12151 (unbounded memory growth via
#   WebSocket → DoS). npm 11.16.0 bundles 6.26.0. The app's own top-level undici
#   is already 7.28.0 (also fixed); this patches npm's bundled copy, which Trivy
#   reports separately.
# - pacote >=21.5.1: closes CVE-2026-9496 (High, DoS via addGitSha; range
#   >= 11.2.7, < 21.5.1). npm 11.16.0 bundles 21.5.0, so this patch is doing
#   real work. pacote is npm's own package fetcher and appears nowhere in any
#   package-lock.json — Trivy sees it only because it scans the image, which is
#   why it surfaced here and not in the dependency-audit jobs.
# - brace-expansion >=5.0.9: closes CVE-2026-13149 (exponential-time DoS),
#   GHSA-mh99-v99m-4gvg (unbounded expansion → OOM, range <=5.0.7) AND
#   GHSA-rgw5-rvv9-x895 / CVE-2026-69152, whose range is 4.0.0 – 5.0.8
#   INCLUSIVE — so each pin in turn has been inside the next advisory's band.
#   That has now happened twice; the version here is a floor to raise, not a
#   value to trust because it was once correct.
#   npm 11.16.0 bundles 5.0.6, so this patch is doing real work. The app's own
#   copy is pinned separately via the package.json overrides block; this patches
#   npm's bundled copy, which Trivy scans as part of the image.
# Patch blocks fail-closed (exit 1) when expected directories disappear, so a
# silent npm-layout drift cannot reintroduce the CVEs.
# `--ignore-scripts` on the global npm upgrade limits root-execution blast
# radius if the registry is compromised. Cache is cleared at the end to avoid
# shipping the downloaded tarballs in the final layer.
# PRISMA_VER is pinned to the package-lock.json `prisma` version (the CLI the
# `migrate` compose service runs); a floating `latest` here breaks build
# reproducibility and risks CLI/generated-client skew. Kept in lockstep with the
# lockfile by scripts/checks/check-dockerfile-prisma-pin.sh.
RUN TAR_VER=7.5.21 && \
    PICOMATCH_VER=4.0.4 && \
    SIGSTORE_VER=4.1.1 && \
    BE_VER=5.0.12 && \
    UNDICI_VER=6.29.1 && \
    IPADDR_VER=10.4.0 && \
    PACOTE_VER=21.5.1 && \
    NPM_VER=11.16.0 && \
    npm install -g "npm@${NPM_VER}" --loglevel=error --ignore-scripts && \
    TAR_DIR=/usr/local/lib/node_modules/npm/node_modules/tar && \
    if [ -d "$TAR_DIR" ]; then \
      CURRENT=$(node -p "require('${TAR_DIR}/package.json').version") && \
      if [ "$(printf '%s\n' "$TAR_VER" "$CURRENT" | sort -V | head -n1)" != "$TAR_VER" ]; then \
        cd "$TAR_DIR" && \
        npm pack "tar@${TAR_VER}" --quiet && \
        tar xzf "tar-${TAR_VER}.tgz" --strip-components=1 && \
        rm -f "tar-${TAR_VER}.tgz" && \
        node -e "const v=require('./package.json').version;if(v!=='${TAR_VER}'){console.error('tar patch failed: got '+v);process.exit(1)}"; \
      else \
        echo "tar ${CURRENT} already >= ${TAR_VER}, skipping patch"; \
      fi; \
    else \
      echo "ERROR: tar directory not found at ${TAR_DIR}; npm layout changed, re-verify patch path" >&2 && exit 1; \
    fi && \
    PICOMATCH_DIR=/usr/local/lib/node_modules/npm/node_modules/tinyglobby/node_modules/picomatch && \
    if [ -d "$PICOMATCH_DIR" ]; then \
      CURRENT=$(node -p "require('${PICOMATCH_DIR}/package.json').version") && \
      if [ "$(printf '%s\n' "$PICOMATCH_VER" "$CURRENT" | sort -V | head -n1)" != "$PICOMATCH_VER" ]; then \
        cd "$PICOMATCH_DIR" && \
        npm pack "picomatch@${PICOMATCH_VER}" --quiet && \
        tar xzf "picomatch-${PICOMATCH_VER}.tgz" --strip-components=1 && \
        rm -f "picomatch-${PICOMATCH_VER}.tgz" && \
        node -e "const v=require('./package.json').version;if(v!=='${PICOMATCH_VER}'){console.error('picomatch patch failed: got '+v);process.exit(1)}"; \
      else \
        echo "picomatch ${CURRENT} already >= ${PICOMATCH_VER}, skipping patch"; \
      fi; \
    else \
      echo "ERROR: picomatch directory not found at ${PICOMATCH_DIR}; npm layout changed, re-verify patch path" >&2 && exit 1; \
    fi && \
    SIGSTORE_DIR=/usr/local/lib/node_modules/npm/node_modules/sigstore && \
    if [ -d "$SIGSTORE_DIR" ]; then \
      CURRENT=$(node -p "require('${SIGSTORE_DIR}/package.json').version") && \
      if [ "$(printf '%s\n' "$SIGSTORE_VER" "$CURRENT" | sort -V | head -n1)" != "$SIGSTORE_VER" ]; then \
        cd "$SIGSTORE_DIR" && \
        npm pack "sigstore@${SIGSTORE_VER}" --quiet && \
        tar xzf "sigstore-${SIGSTORE_VER}.tgz" --strip-components=1 && \
        rm -f "sigstore-${SIGSTORE_VER}.tgz" && \
        node -e "const v=require('./package.json').version;if(v!=='${SIGSTORE_VER}'){console.error('sigstore patch failed: got '+v);process.exit(1)}"; \
      else \
        echo "sigstore ${CURRENT} already >= ${SIGSTORE_VER}, skipping patch"; \
      fi; \
    else \
      echo "ERROR: sigstore directory not found at ${SIGSTORE_DIR}; npm layout changed, re-verify patch path" >&2 && exit 1; \
    fi && \
    BE_DIR=/usr/local/lib/node_modules/npm/node_modules/brace-expansion && \
    if [ -d "$BE_DIR" ]; then \
      CURRENT=$(node -p "require('${BE_DIR}/package.json').version") && \
      if [ "$(printf '%s\n' "$BE_VER" "$CURRENT" | sort -V | head -n1)" != "$BE_VER" ]; then \
        cd "$BE_DIR" && \
        npm pack "brace-expansion@${BE_VER}" --quiet && \
        tar xzf "brace-expansion-${BE_VER}.tgz" --strip-components=1 && \
        rm -f "brace-expansion-${BE_VER}.tgz" && \
        node -e "const v=require('./package.json').version;if(v!=='${BE_VER}'){console.error('brace-expansion patch failed: got '+v);process.exit(1)}"; \
      else \
        echo "brace-expansion ${CURRENT} already >= ${BE_VER}, skipping patch"; \
      fi; \
    else \
      echo "ERROR: brace-expansion directory not found at ${BE_DIR}; npm layout changed, re-verify patch path" >&2 && exit 1; \
    fi && \
    PACOTE_DIR=/usr/local/lib/node_modules/npm/node_modules/pacote && \
    if [ -d "$PACOTE_DIR" ]; then \
      CURRENT=$(node -p "require('${PACOTE_DIR}/package.json').version") && \
      if [ "$(printf '%s\n' "$PACOTE_VER" "$CURRENT" | sort -V | head -n1)" != "$PACOTE_VER" ]; then \
        cd "$PACOTE_DIR" && \
        npm pack "pacote@${PACOTE_VER}" --quiet && \
        tar xzf "pacote-${PACOTE_VER}.tgz" --strip-components=1 && \
        rm -f "pacote-${PACOTE_VER}.tgz" && \
        node -e "const v=require('./package.json').version;if(v!=='${PACOTE_VER}'){console.error('pacote patch failed: got '+v);process.exit(1)}"; \
      else \
        echo "pacote ${CURRENT} already >= ${PACOTE_VER}, skipping patch"; \
      fi; \
    else \
      echo "ERROR: pacote directory not found at ${PACOTE_DIR}; npm layout changed, re-verify patch path" >&2 && exit 1; \
    fi && \
    IPADDR_DIR=/usr/local/lib/node_modules/npm/node_modules/ip-address && \
    if [ -d "$IPADDR_DIR" ]; then \
      CURRENT=$(node -p "require('${IPADDR_DIR}/package.json').version") && \
      if [ "$(printf '%s\n' "$IPADDR_VER" "$CURRENT" | sort -V | head -n1)" != "$IPADDR_VER" ]; then \
        cd "$IPADDR_DIR" && \
        npm pack "ip-address@${IPADDR_VER}" --quiet && \
        tar xzf "ip-address-${IPADDR_VER}.tgz" --strip-components=1 && \
        rm -f "ip-address-${IPADDR_VER}.tgz" && \
        node -e "const v=require('./package.json').version;if(v!=='${IPADDR_VER}'){console.error('ip-address patch failed: got '+v);process.exit(1)}"; \
      else \
        echo "ip-address ${CURRENT} already >= ${IPADDR_VER}, skipping patch"; \
      fi; \
    else \
      echo "ERROR: ip-address directory not found at ${IPADDR_DIR}; npm layout changed, re-verify patch path" >&2 && exit 1; \
    fi && \
    UNDICI_DIR=/usr/local/lib/node_modules/npm/node_modules/undici && \
    if [ -d "$UNDICI_DIR" ]; then \
      CURRENT=$(node -p "require('${UNDICI_DIR}/package.json').version") && \
      if [ "$(printf '%s\n' "$UNDICI_VER" "$CURRENT" | sort -V | head -n1)" != "$UNDICI_VER" ]; then \
        cd "$UNDICI_DIR" && \
        npm pack "undici@${UNDICI_VER}" --quiet && \
        tar xzf "undici-${UNDICI_VER}.tgz" --strip-components=1 && \
        rm -f "undici-${UNDICI_VER}.tgz" && \
        node -e "const v=require('./package.json').version;if(v!=='${UNDICI_VER}'){console.error('undici patch failed: got '+v);process.exit(1)}"; \
      else \
        echo "undici ${CURRENT} already >= ${UNDICI_VER}, skipping patch"; \
      fi; \
    else \
      echo "ERROR: undici directory not found at ${UNDICI_DIR}; npm layout changed, re-verify patch path" >&2 && exit 1; \
    fi && \
    cd / && \
    npm cache clean --force >/dev/null 2>&1 && \
    rm -rf /root/.npm /tmp/* && \
    # Post-patch invariant assertion: fail the build if any expected version is missing.
    [ "$(npm -v)" = "${NPM_VER}" ] && \
    node -e "const v=require('/usr/local/lib/node_modules/npm/node_modules/tar/package.json').version,c=v.split('.').map(Number),m='${TAR_VER}'.split('.').map(Number);for(let i=0;i<m.length;i++){const a=c[i]||0;if(a>m[i])break;if(a<m[i]){console.error('tar still '+v);process.exit(1)}}" && \
    node -e "const v=require('/usr/local/lib/node_modules/npm/node_modules/tinyglobby/node_modules/picomatch/package.json').version,c=v.split('.').map(Number),m='${PICOMATCH_VER}'.split('.').map(Number);for(let i=0;i<m.length;i++){const a=c[i]||0;if(a>m[i])break;if(a<m[i]){console.error('picomatch still '+v);process.exit(1)}}" && \
    node -e "const v=require('/usr/local/lib/node_modules/npm/node_modules/sigstore/package.json').version,c=v.split('.').map(Number),m='${SIGSTORE_VER}'.split('.').map(Number);for(let i=0;i<m.length;i++){const a=c[i]||0;if(a>m[i])break;if(a<m[i]){console.error('sigstore still '+v);process.exit(1)}}" && \
    node -e "const v=require('/usr/local/lib/node_modules/npm/node_modules/brace-expansion/package.json').version,c=v.split('.').map(Number),m='${BE_VER}'.split('.').map(Number);for(let i=0;i<m.length;i++){const a=c[i]||0;if(a>m[i])break;if(a<m[i]){console.error('brace-expansion still '+v);process.exit(1)}}" && \
    node -e "const v=require('/usr/local/lib/node_modules/npm/node_modules/pacote/package.json').version,c=v.split('.').map(Number),m='${PACOTE_VER}'.split('.').map(Number);for(let i=0;i<m.length;i++){const a=c[i]||0;if(a>m[i])break;if(a<m[i]){console.error('pacote still '+v);process.exit(1)}}" && \
    node -e "const v=require('/usr/local/lib/node_modules/npm/node_modules/undici/package.json').version,c=v.split('.').map(Number),m='${UNDICI_VER}'.split('.').map(Number);for(let i=0;i<m.length;i++){const a=c[i]||0;if(a>m[i])break;if(a<m[i]){console.error('undici still '+v);process.exit(1)}}" && \
    node -e "const v=require('/usr/local/lib/node_modules/npm/node_modules/ip-address/package.json').version,c=v.split('.').map(Number),m='${IPADDR_VER}'.split('.').map(Number);for(let i=0;i<m.length;i++){const a=c[i]||0;if(a>m[i])break;if(a<m[i]){console.error('ip-address still '+v);process.exit(1)}}"

# Prisma CLI: COPY the self-contained closure from the dedicated `prisma-cli`
# stage (isolated npm install with .npmrc), NOT a runner-side `npm install`
# (which re-resolves the whole app tree → ERESOLVE) and NOT a cherry-pick from
# the app node_modules (misses deep transitive deps like `effect`). This brings
# the CLI + its non-@prisma transitive deps (effect, mysql2, postgres, …) into
# the runner's node_modules.
COPY --from=prisma-cli /prisma-cli/node_modules ./node_modules

# The CLI-stage COPY above overwrites @prisma/* with the CLI's set, which lacks
# the app-runtime packages (driver-adapter-utils, generated client). Overlay the
# builder's COMPLETE @prisma/* — it is a superset (CLI deps: config/engines/dev,
# AND app runtime: adapter-pg/client/driver-adapter-utils) — plus the generated
# client, so the worker + app can resolve the adapter at runtime.
COPY --from=builder /app/node_modules/@prisma ./node_modules/@prisma
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma

# One-off RDS role bootstrap (run via ECS Exec on a fresh environment; uses the
# `pg` module copied below, so no psql binary is needed). Plain .mjs — not bundled.
COPY --from=builder --chown=nextjs:nodejs /app/scripts/bootstrap-rds-roles.mjs ./scripts/bootstrap-rds-roles.mjs
# DB grant audit + its expected-ACL manifest. The migrate task runs this right
# after `prisma migrate deploy` (see infra/terraform/ecs.tf), so a migration that
# over-grants fails the task before any service is advanced. It needs a SUPERUSER
# connection, and only tasks in the ECS SG can reach RDS.
COPY --from=builder --chown=nextjs:nodejs /app/scripts/audit-db-grants.mjs ./scripts/audit-db-grants.mjs
COPY --from=builder --chown=nextjs:nodejs /app/scripts/checks/db-grants-manifest.json ./scripts/checks/db-grants-manifest.json
# Pre-migration attestation gate for the RLS-enforce flip. The migrate task runs it
# BEFORE `prisma migrate deploy` (see infra/terraform/ecs.tf); it needs only `pg`.
COPY --from=builder --chown=nextjs:nodejs /app/scripts/rls-enforce-preflight.mjs ./scripts/rls-enforce-preflight.mjs
# The PRESCRIPTIVE half of the same audit — privileges that must never be held,
# whatever the live database says. Both consumers above read it, and both now
# fail closed without it: shipping the scripts and the descriptive manifest but
# NOT this file left the control inert in the production image while every local
# check stayed green. `scripts/checks/check-runtime-image-assets.mjs` derives the
# required set from the scripts themselves — transitively through their local
# imports — so a third data file cannot be forgotten the same way.
COPY --from=builder --chown=nextjs:nodejs /app/scripts/checks/app-role-denied-privileges.json ./scripts/checks/app-role-denied-privileges.json
# The loader/validator both scripts above import. A shared module is a runtime
# asset exactly like the JSON — `check-mjs-imports.mjs` proves a specifier
# resolves in the REPO, not in the image — so the same gate derives it from their
# import statements.
COPY --from=builder --chown=nextjs:nodejs /app/scripts/lib/denied-privileges.mjs ./scripts/lib/denied-privileges.mjs
# The SCRAM verifier helper and the statement-text settings list bootstrap-rds-roles.mjs imports.
COPY --from=builder --chown=nextjs:nodejs /app/scripts/lib/scram-verifier.mjs ./scripts/lib/scram-verifier.mjs
COPY --from=builder --chown=nextjs:nodejs /app/scripts/lib/statement-text-settings.mjs ./scripts/lib/statement-text-settings.mjs

# Audit outbox worker (bundled by esbuild; pg + deps are external)
COPY --from=builder --chown=nextjs:nodejs /app/dist/audit-outbox-worker.js ./dist/audit-outbox-worker.js
# Retention-GC worker (bundled by esbuild; pg + deps are external)
COPY --from=builder --chown=nextjs:nodejs /app/dist/retention-gc-worker.js ./dist/retention-gc-worker.js
# Audit-anchor publisher (bundled by esbuild; pg + deps are external, the S3 SDK is inlined)
COPY --from=builder --chown=nextjs:nodejs /app/dist/audit-anchor-publisher.js ./dist/audit-anchor-publisher.js
# Audit-chain verify worker (bundled by esbuild; pg + deps are external)
COPY --from=builder --chown=nextjs:nodejs /app/dist/audit-chain-verify-worker.js ./dist/audit-chain-verify-worker.js
COPY --from=builder /app/node_modules/pg ./node_modules/pg
COPY --from=builder /app/node_modules/pg-connection-string ./node_modules/pg-connection-string
COPY --from=builder /app/node_modules/pg-int8 ./node_modules/pg-int8
COPY --from=builder /app/node_modules/pg-pool ./node_modules/pg-pool
COPY --from=builder /app/node_modules/pg-protocol ./node_modules/pg-protocol
COPY --from=builder /app/node_modules/pg-types ./node_modules/pg-types
COPY --from=builder /app/node_modules/pgpass ./node_modules/pgpass
COPY --from=builder /app/node_modules/postgres-array ./node_modules/postgres-array
COPY --from=builder /app/node_modules/postgres-bytea ./node_modules/postgres-bytea
COPY --from=builder /app/node_modules/postgres-date ./node_modules/postgres-date
COPY --from=builder /app/node_modules/postgres-interval ./node_modules/postgres-interval
COPY --from=builder /app/node_modules/split2 ./node_modules/split2
COPY --from=builder /app/node_modules/xtend ./node_modules/xtend

# Amazon RDS server-certificate trust anchors.
#
# RDS presents certificates signed by Amazon's own RDS CAs, which are in NO
# public trust store. Current node-postgres treats `sslmode=require` as
# verify-full, so without a root CA every DB connection to RDS fails with
# SELF_SIGNED_CERT_IN_CHAIN — app, both workers, the migrate task and the audit
# grant check alike. RDS PostgreSQL 15+ also sets rds.force_ssl=1 by default, so
# connecting WITHOUT TLS is refused outright: there is no "just drop SSL" path.
# The DB URLs point at this file via `?sslmode=verify-full&sslrootcert=...`.
#
# Fetched, not vendored: `.gitignore` blanket-ignores *.pem to keep private keys
# out of the repo, so a committed bundle would be silently skipped by `git add`
# and the image would ship without it. Pinning the digest here keeps the review
# property that vendoring would have given — a changed trust store shows up as a
# changed pin in the diff, and an unannounced swap fails the build instead of
# silently widening what we trust.
#
# This is the GLOBAL bundle (all regions). verify-full also pins the hostname,
# so the extra regions' CAs do not broaden what an attacker can present for our
# endpoint. An operator wanting the smallest trust set can point sslrootcert at
# a single-region bundle instead; nothing here hardcodes a region.
#
# AWS rotates this bundle. When it does, the build fails on the checksum: fetch
# the new one, diff the certificate list, and move the pin deliberately.
ARG RDS_CA_BUNDLE_URL=https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem
ARG RDS_CA_BUNDLE_SHA256=90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b
RUN mkdir -p /app/certs && \
    wget -qO /app/certs/rds-global-bundle.pem "${RDS_CA_BUNDLE_URL}" && \
    echo "${RDS_CA_BUNDLE_SHA256}  /app/certs/rds-global-bundle.pem" | sha256sum -c - && \
    grep -q "BEGIN CERTIFICATE" /app/certs/rds-global-bundle.pem && \
    ! grep -q "PRIVATE KEY" /app/certs/rds-global-bundle.pem && \
    chown -R nextjs:nodejs /app/certs && chmod 0444 /app/certs/rds-global-bundle.pem

USER nextjs

EXPOSE 3000
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

CMD ["node", "server.js"]
