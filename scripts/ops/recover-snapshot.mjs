// Offline only: verify the whole migration snapshot before creating a new file.
import fs from "node:fs";
import path from "node:path";
import { unseal } from "../../src/lib/db/helpers/envelope.mjs";
import { vaultKey } from "../../src/lib/db/helpers/vaultTransit.mjs";

const [archive, keyDir, output] = process.argv.slice(2);
if (!archive || !keyDir || !output || !["db.json.enc", "data.sqlite.enc"].includes(path.basename(archive))) {
  console.error("Usage: node scripts/ops/recover-snapshot.mjs <data.sqlite.enc|db.json.enc> <provider-key-dir> <new-output-file>");
  process.exit(2);
}
try {
  const value = fs.readFileSync(archive, "utf8");
  const version = Number(/^v1:([1-9][0-9]{0,8}):/.exec(value)?.[1]);
  if (!version) throw new Error();
  const key = process.env.PROXYROUTE_PROVIDER_KEY_MODE === "vault"
    ? (await vaultKey(path.resolve(keyDir), version)).key
    : fs.readFileSync(path.join(keyDir, "v" + version + ".key"));
  const bytes = unseal({ key, version }, ["migration-backup", path.basename(archive, ".enc")], value);
  fs.writeFileSync(output, bytes, { mode: 0o600, flag: "wx", flush: true });
} catch {
  console.error("Snapshot recovery failed. Check the archive, matching key version and unused output path.");
  process.exitCode = 1;
}
