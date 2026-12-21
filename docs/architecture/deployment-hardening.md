# Gateway runtime privileges

[Docker deployment](../../DOCKER.md) explains the default source build and the
verified image override. The gateway runs as UID/GID 1000 with a read-only
root filesystem, no capabilities and no privilege escalation. The named
volume keeps the application state and provider encryption keys. Temporary
files, home and the Next.js cache use separate writable mounts. Headroom
shares the gateway's network namespace so its loopback listener stays private;
it does not receive gateway secrets or the data mount.

## Managed systemd hosts

The [stock unit](../../scripts/ops/systemd/proxyroute.service) runs as the
dedicated `proxyroute` user without capabilities and isolates kernel controls,
other users' homes and processes, and temporary files. Node can still use JIT,
launch ordinary child processes and use Unix and IP sockets. The application
tree is read-only to the gateway. Its writable persistent paths are
`/opt/proxyroute_data` (SQLite, home, and dashboard update requests and status)
and the systemd managed `/var/lib/proxyroute-keys` (provider keys). Keep
`/etc/proxyroute.env` root owned and mode `0600`.

The root updater is a separate unit. It consumes the dashboard's request as a
signal, verifies release material and replaces the installed package. Its
service and path unit are unchanged. Container deployments replace the image.
Host changes such as privileged MITM or installing system dependencies should
be performed separately by an operator.

For an existing managed installation, back up your data and keys, then use
the **verified installer** with `--upgrade` as described in the
[installation guide](../INSTALL.md). The installer runs the signed package
update, then refreshes an unchanged stock service with no drop-ins if it is
healthy on the default loopback endpoint. It restores the previous unit and
rechecks health if the new sandbox fails. This unit rollback keeps the
successfully installed package and existing state. A package update via
`sudo update` or the dashboard alone does not refresh the unit.

On a custom service or a deployment with drop-ins, review the stock unit and
merge the hardening into your existing configuration. Preserve the actual
service account, read/write paths, configured listener and updater watch path.
For older manually installed services that run as root, see the
[legacy service hardening procedure](../INSTALL.md). The permission helper
keeps owner-executable data files executable after migration, while restricting
access by other users and leaving the service environment file root owned.

## Optional systemd resource limits

After the baseline is running, create a named drop-in at
`/etc/systemd/system/proxyroute.service.d/60-resources.conf`. Examples for a
small instance:

```ini
[Service]
CPUQuota=200%
MemoryHigh=1536M
MemoryMax=2G
TasksMax=256
```

Reload systemd, restart ProxyRoute, and check `GET /api/health` plus your usual
traffic. Tasks include threads and worker processes. Choose limits based on
measured load; they may otherwise interrupt large requests, browser sessions
or media jobs. Remove that drop-in, reload and restart to remove the limits.
