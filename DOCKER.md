# Docker deployment

The repository Dockerfile builds the application in a Node 22 Alpine builder and copies the standalone build into a runtime image. The image listens on port `20128`, binds `0.0.0.0`, uses `/app/data` for `DATA_DIR`, and starts as UID and GID 1000. It checks `/api/health` every 30 seconds. It includes `ffmpeg` and the lazy runtime dependencies.

## Build the image

```sh
docker build -t proxyroute .
```

Create a private environment file with strong, unique values for `JWT_SECRET`, `API_KEY_SECRET`, and `MACHINE_ID_SALT`; optionally set `INITIAL_PASSWORD`. See [configuration](docs/CONFIGURATION.md) before starting. Do not publish the file or its values.

```sh
docker volume create proxyroute-data
docker run -d --name proxyroute --restart unless-stopped \
  --init --read-only --cap-drop ALL --security-opt no-new-privileges:true --ulimit core=0 \
  --tmpfs /tmp:rw,nosuid,nodev,mode=1777 \
  --tmpfs /app/data-home:rw,nosuid,nodev,uid=1000,gid=1000,mode=0700 \
  --tmpfs /app/.next/cache:rw,nosuid,nodev,uid=1000,gid=1000,mode=0700 \
  -e HOME=/app/data-home -e DATA_DIR=/app/data -e PROXYROUTE_DOCKER_LOOPBACK=1 \
  --env-file .env -p 127.0.0.1:20128:20128 \
  -v proxyroute-data:/app/data proxyroute
```

Use `PROXYROUTE_DOCKER_LOOPBACK=1` only with a port published to host loopback as shown. It permits HTTP dashboard cookies for localhost through the detected private Docker gateway when no forwarding headers are present. It does not enable local-only setup or administrative actions. For remote access use trusted HTTPS, remove this exception and set `AUTH_COOKIE_SECURE=true`.

On a fresh image without `INITIAL_PASSWORD`, wait for the container to become healthy, then set your dashboard password locally:

```sh
docker exec -it proxyroute node setup-password.mjs
```

Enter your new password twice, then open `http://localhost:20128/dashboard`. This one-time command works inside the container because Docker bridge connections are not local setup connections. It cannot reset an existing password. The published 1.1.0 image lacks this command; use a strong, unique `INITIAL_PASSWORD` before first start on that version. Check health with `curl http://localhost:20128/api/health` and logs with `docker logs proxyroute`.

## Compose from source

From a trusted checkout of the intended release, create the private `.env` file described above and run:

```sh
docker compose up -d --build --wait
```

Compose builds `proxyroute:local` from this checkout. Use the same command after checking out a newer release. Verify the app version, health and dashboard sign-in:

```sh
docker compose exec -T proxyroute node -p "require('./package.json').version"
curl -fsS http://127.0.0.1:20128/api/health
```

Only the gateway port is published, on host loopback. The gateway has a read-only root filesystem, no Linux capabilities, and cannot gain privileges. The existing named volume stays at `/app/data`; temporary storage, the container home and the Next.js cache use separate writable mounts. Put persistent files in the data volume or on an explicit, narrowly scoped mount.

### Compose from a verified release image

Use the release override with Docker Compose v2.24.4 or newer. Take the version and multi-platform manifest digest from the **Create and verify version manifest** step of a successful [Docker publish run](https://github.com/ckrkmz/proxyroute/actions/workflows/docker-publish.yml) for that release. Inspect the numbered registry tag and confirm its `Digest:` matches that published result:

```sh
docker buildx imagetools inspect "ghcr.io/ckrkmz/proxyroute:<verified-version>"
```

Set both parts of the pin together in your protected deployment environment, then apply it (use the numbered version without `v` and the 64 hex digits without `sha256:`):

```sh
export PROXYROUTE_RELEASE_VERSION='<verified-version>'
export PROXYROUTE_RELEASE_SHA256='<verified-manifest-sha256>'
docker compose -f docker-compose.yml -f docker-compose.release.yml up -d --wait
```

The release override removes the build and pulls the selected digest when it is missing locally. Keep these two Compose files in the command for subsequent operations on that deployment. When no verified image exists for the release, use the source build above. The npm release's signed checksum is for the npm archive; it does not authenticate the container image.

### Upgrading an existing Compose deployment

Back up your state, keep your existing `.env`, and run from the same deployment directory or with the same project name. Replace the old Compose file with the updated one and use either deployment command above. If the old volume is already writable by UID/GID 1000, it needs no migration. Before upgrading a volume originally used by a root container or a different UID, stop the old deployment and fix the ownership of its state with your administrator account. Do not delete or replace the volume. Review health, version and sign-in after replacement.

For optional resource limits, add `-f docker-compose.resources.yml` after the other Compose files and before `up`. The example limits CPU, memory and process count independently for the two containers. Size it for your workload, especially if browser workers, media processing or large payloads are in use.

The host systemd updater is not a container update mechanism. Rebuild and redeploy the image for updates. Preserve the data volume and matching secrets, and follow [operations](docs/OPERATIONS.md) for backups and recovery. See [installation](docs/INSTALL.md) for reverse-proxy and initial-access guidance.

## Container lifecycle

```sh
docker logs -f proxyroute
docker stop proxyroute
docker start proxyroute
```

To replace a container after building a new image, stop and remove the old container, then repeat the `docker run` command with the same environment file and data volume:

```sh
docker stop proxyroute
docker rm proxyroute
docker build -t proxyroute .
```

Removing a container does not remove its named volume unless requested separately. Do not remove the volume until you have verified a recoverable backup. A previous image alone does not roll back database migrations; follow the restore guidance in [operations](docs/OPERATIONS.md).

For Compose, use the same file selection as at deployment:

```sh
docker compose ps
docker compose logs -f proxyroute
```

Review the output of `docker compose config` before deploying. Take care: it can contain interpolated environment values and should not be published.

## Persistence and recovery

The main SQLite file is `/app/data/db/data.sqlite`; migration backups are under `/app/data/db/backups`. Other state, including the initial password file before it is changed, lives under `DATA_DIR`. Legacy JSON files may exist for migration; they are not the current primary database.

The named volume persists across container replacement. To use a bind mount with `docker run`, replace `-v proxyroute-data:/app/data` with `-v "$HOME/.proxyroute:/app/data"`. Use a named volume for automatic initialization. Existing bind mounts must already be writable by UID and GID 1000. The image does not change host file ownership. Check permissions before replacement and keep the previous image and matching backup for recovery.

Do not copy a live SQLite file. Stop the container and write two encrypted archives, because by default the volume also holds the provider keys: whoever opens a single copy of the whole volume can open every provider account. gpg asks for a passphrase each time; use two different ones and store the archives apart.

```sh
(set -euo pipefail; umask 077
image=$(docker inspect -f '{{.Image}}' proxyroute)
volume() { docker run --rm --volumes-from proxyroute:ro --entrypoint tar "$image" -C /app/data -cf - "$@"; }
docker stop proxyroute
trap 'docker start proxyroute' EXIT
volume --exclude=./provider-keys . | gpg --symmetric --cipher-algo AES256 -o proxyroute-data.tar.gpg
volume ./provider-keys | gpg --symmetric --cipher-algo AES256 -o proxyroute-keys.tar.gpg)
```

Run it in Bash. Keep a protected copy of the env file too: `JWT_SECRET`, `API_KEY_SECRET` and `MACHINE_ID_SALT` must match. To restore, unpack **both** archives into a new, empty volume and start a container with that volume and the original env file:

```sh
for part in data keys; do
  gpg --decrypt "proxyroute-$part.tar.gpg" |
    docker run --rm -i -v proxyroute-restored:/app/data --entrypoint tar proxyroute -C /app/data -xf -
done
```

Migration backups inside the volume are not a substitute. Test recovery separately before exposing restored traffic. See [operations](docs/OPERATIONS.md).

## Network and configuration

| Setting | Image default | Notes |
| --- | --- | --- |
| `DATA_DIR` | `/app/data` | Keep it aligned with the persistent mount. |
| `PORT` | `20128` | Container port; adjust the published mapping if changed. |
| `HOSTNAME` | `0.0.0.0` | Bind inside the container; publishing to host loopback limits host exposure. |
| `NODE_ENV` | `production` | Set by the image. |
| `JWT_SECRET` | Not set by image | Configure a strong value for the image's non-loopback bind. |
| `INITIAL_PASSWORD` | Not set by image | If unset on first run, use the local setup command above. |

Set unique `API_KEY_SECRET` and `MACHINE_ID_SALT` too. Keep the env file protected and outside source control. Existing database settings persist across container replacement, so changing `INITIAL_PASSWORD` is not a general password reset. For recovery, see [administration](docs/ADMINISTRATION.md).

Docker port publishing, reverse proxies and firewall rules are separate controls. When a reverse proxy is used, configure `TRUSTED_PROXIES` only for the proxy hops that should supply client addresses; ensure forwarding headers are overwritten or appended safely. Disabling `tunnelDashboardAccess` blocks dashboard traffic through a proxy except the health endpoint. See [installation](docs/INSTALL.md) and [configuration](docs/CONFIGURATION.md).

## Headroom sidecar

Compose runs digest-pinned Headroom 0.46.0 in the gateway's network namespace, bound only to `http://127.0.0.1:8787`. No host port is published for Headroom. Only ProxyRoute receives the gateway env file. Compose checks Headroom's process liveness locally so deployment health does not depend on a provider. Use the deployment commands above to manage both services together. If Token Saver still shows the old `http://headroom:8787`, change it to the loopback URL above and recheck.

For a separate installation, stop the old proxy, upgrade in its Python environment with `pip install --upgrade "headroom-ai[proxy]>=0.43.0"`, verify `headroom --version`, then restart it. External instances are not upgraded or stopped by ProxyRoute. Do not pass provider keys to the compression service. Keep the MCP reader disabled. A gateway update alone does not replace the Compose file or an external service.

## Image build options

The multistage Dockerfile accepts these build arguments:

| Argument | Default | Purpose |
| --- | --- | --- |
| `NODE_IMAGE` | `node:22.23.4-alpine` | Base image for builder and runtime. |
| `ALPINE_MIRROR` | `dl-cdn.alpinelinux.org` | Alpine package mirror. |
| `NPM_REGISTRY` | `https://registry.npmjs.org/` | npm registry for build dependencies. |
| `APP_VERSION` | `unknown` | OCI image version label. |

For example, substitute an approved version label:

```sh
docker build --build-arg 'APP_VERSION=<version>' -t proxyroute .
```

The builder installs build tools, application dependencies and lazy runtime dependencies; the runner contains the standalone app, Node runtime and `ffmpeg`. Browser binaries are separate from `playwright-core`. An image built from a trusted checkout is distinct from the signed npm release archive; the archive signature does not authenticate a separately built image.

## Image publishing workflow

The repository contains `.github/workflows/docker-publish.yml` for tag-driven or manually dispatched image builds. Its behavior is separate from the SSH-signed release updater:

- It validates a Docker-compatible `v`-prefixed semver tag against both package versions; build metadata using `+` is rejected.
- It builds `linux/amd64` and `linux/arm64`, tests `/api/health` on each, inspects the multi-platform manifest and tests the resolved image before promotion.
- Stable tag pushes can promote `latest`; prereleases do not promote it automatically. Manual runs use `release_tag` and an explicit `promote_latest` option, defaulting to false.
- The workflow publishes GHCR images for the repository and restricts Docker Hub publishing to the main repository. Docker Hub publication requires `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN`; GHCR uses `GITHUB_TOKEN` with package write permission.
- Repository variables `ALPINE_MIRROR` and `NPM_REGISTRY` override build mirrors. The workflow uses the selected tag for application source and the workflow revision's Dockerfile for recovery builds.
- A tag push does not itself create a GitHub Release. Image tags may be republished; pin an independently verified digest when immutability matters.

For a manual workflow run, provide an existing release tag and choose whether to promote it. For example, these are workflow inputs, not shell commands:

```text
release_tag: v<version>
promote_latest: false
```

The workflow uses the tag's version without `v` for the image tag. A deliberate `promote_latest: true` can move `latest` to the selected version; it is not required for a normal numbered-image republish. Inspect the resulting manifest and health before deploying it. A digest pin identifies an exact published manifest, whereas a mutable tag can later refer to a different one.

## First-run checklist

1. Confirm the image is built from the intended source and version.
2. Set the three distinct secrets described in [configuration](docs/CONFIGURATION.md).
3. Protect `.env` and ensure `DATA_DIR` resolves to the mounted data volume.
4. Bind the published port to the intended interface and set up TLS before remote use.
5. Retrieve the initial password securely and change it after signing in.
6. Add a provider, create a gateway key and test a request from an authorized client.
7. Set up a protected off-host backup and test a restore.

## Inspect the deployment

```sh
docker ps --filter name=proxyroute
docker inspect proxyroute
docker volume inspect proxyroute-data
curl http://localhost:20128/api/health
```

Inspection output may expose environment values or mount paths. Treat it as sensitive and redact it before sharing. The health endpoint reports application liveness; it does not by itself prove that provider credentials, a gateway key or an upstream model work.

## Before replacing an image

1. Record the deployed image identity and configuration without publishing secrets.
2. Check that the intended new image comes from a source you trust.
3. Back up the data volume and the matching environment and identity material.
4. Keep the previous image and a tested restore procedure available.
5. Rebuild or acquire the replacement image and recreate the container with the same persistent data mount.
6. Check `/api/health`, inspect logs, then test authenticated gateway access.

The image replacement process and the signed host updater are separate. A successful host updater check does not verify that a container image has been replaced. For a database migration failure or incompatible rollback, restore the matching backup rather than assuming that reinstalling the older image is sufficient.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Container exits at startup | Inspect `docker logs proxyroute`; check `JWT_SECRET`, port conflicts and data-directory permissions. |
| Dashboard is unreachable | Check `docker ps`, published ports, bind address, host firewall and proxy routing. |
| Initial password missing | Confirm the mounted volume and whether `INITIAL_PASSWORD` was supplied or a password was already configured. |
| State disappears after replacement | Confirm `DATA_DIR=/app/data` and reuse the original named volume or bind mount. |
| Headroom is unavailable | Check `docker compose ps`, the dashboard URL and whether the services share a network. |
| Proxy requests receive 403 | Check `tunnelDashboardAccess`, trusted hops and the forwarded headers. |
| Update appears absent | The host `update` script does not replace container images; rebuild and redeploy. |
