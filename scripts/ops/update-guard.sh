#!/usr/bin/env bash
# Guard installed 24 Nov 2026. The Community Scripts updater reinstalls the
# upstream npm "proxyroute" package, which cannot open the encrypted database of
# this build (schema 11): every API key would stop working.
cat >&2 <<"MSG"
This container runs the proxyroute build (0.5.1).
The Community Scripts update would replace it with the upstream package,
which cannot read the encrypted database. Update has been blocked.

Upgrade with a release package instead; follow the internal production
upgrade runbook (kept outside the public repository). The original updater is kept at
/usr/bin/update.community-scripts; run it only after migrating back to upstream.
MSG
exit 1
