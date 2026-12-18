# Docker deployment

The repository Dockerfile builds the application in a Node 22 Alpine builder and copies the standalone build into a runtime image. The image listens on port `20128`, binds `0.0.0.0`, uses `/app/data` for `DATA_DIR`, and runs as the `node` user (UID 1000) from startup. It checks `/api/health` every 30 seconds. It includes `ffmpeg` and the lazy runtime dependencies.

## Build the image

```sh
docker build -t proxyroute .
```

Create a private environment file with strong, unique values for `JWT_SECRET`, `API_KEY_SECRET`, and `MACHINE_ID_SALT`; optionally set `INITIAL_PASSWORD`. See [configuration](docs/CONFIGURATION.md) before starting. Do not publish the file or its values.

```sh
docker volume create proxyroute-data
docker run -d --name proxyroute --restart unless-stopped \
  --env-file .env -p 127.0.0.1:20128:20128 \
  -v proxyroute-data:/app/data proxyroute
```

Ensure `.env` does not override `DATA_DIR` to a location outside the mounted volume. On a fresh 1.1.1 image without `INITIAL_PASSWORD`, wait for the container to become healthy, then set your dashboard password locally:

```sh
docker exec -it proxyroute node setup-password.mjs
```

Enter your new password twice, then open `http://localhost:20128/dashboard`. This one-time command works inside the container because Docker bridge connections are not local setup connections. It cannot reset an existing password. The published 1.1.0 image lacks this command; use a strong, unique `INITIAL_PASSWORD` before first start on that version. Check health with `curl http://localhost:20128/api/health` and logs with `docker logs proxyroute`.

## Compose

The supplied `docker-compose.yml` pins published GHCR images by version and digest. It reads `.env`, mounts the named `proxyroute-data` volume at `/app/data`, and publishes only the gateway on host loopback (port 20128). A local source change is not present in a previously published image.

```sh
docker compose up -d
docker compose logs -f proxyroute
```

For a local build, set the gateway image in a deployment copy of the Compose file to `proxyroute`. To upgrade a pinned image, verify the new published manifest and update its version and digest together, then run `docker compose pull` and `docker compose up -d`. Check `curl -fsS http://127.0.0.1:20128/api/health` and sign in. A pull without a pin change will retain the old version.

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

For Compose after changing the image or configuration:

```sh
docker compose up -d
docker compose ps
docker compose logs -f proxyroute
```

Review the output of `docker compose config` before deploying. Take care: it can contain interpolated environment values and should not be published.

## Persistence and recovery

The main SQLite file is `/app/data/db/data.sqlite`; migration backups are under `/app/data/db/backups`. Other state, including the initial password file before it is changed, lives under `DATA_DIR`. Legacy JSON files may exist for migration; they are not the current primary database.

The named volume in the example persists across container replacement. A bind mount is also possible:

```sh
docker run -d --name proxyroute --restart unless-stopped \
  --env-file .env -p 127.0.0.1:20128:20128 \
  -v "$HOME/.proxyroute:/app/data" proxyroute
```

Use either this command or the named-volume example, not both with the same container name. Use a named volume for automatic initialization. Existing bind mounts must already be writable by UID 1000. The image no longer changes host file ownership. Check permissions before replacement and keep the previous image and matching backup for recovery. The image also uses `/app/data-home` internally; persist `/app/data` for application state.

Back up the complete data directory and matching environment secrets using a SQLite-consistent method; do not copy a live SQLite file in isolation or mix it with stale WAL/SHM files. Scrubbed update backups are not a substitute for a full recovery backup. Test recovery separately before exposing restored traffic. See [operations](docs/OPERATIONS.md).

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

Compose runs Headroom 0.46.0 in the gateway's network namespace, bound only to `http://127.0.0.1:8787`. No host port is published for Headroom. Only ProxyRoute receives the gateway env file. Start or recreate both services together with `docker compose up -d`. If Token Saver still shows the old `http://headroom:8787`, change it to the loopback URL above and recheck.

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
