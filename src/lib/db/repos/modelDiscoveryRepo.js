import { getAdapter } from "../driver.js";
import { makeKv } from "../helpers/kvStore.js";
import { streamAuditEntry } from "../../observability/auditStream.js";
import { createAuditRow, writeAuditEntry } from "./auditRepo.js";
import { writeInboxNotice } from "./notificationsRepo.js";
import { redactLogValue } from "../../observability/logPrivacy.js";

const discoveryKv = makeKv("modelDiscovery");
const disabledKv = makeKv("disabledModels");
const seenKey = (provider) => `seen:${provider}`;
const NOTICE_TYPE = "model.discovery";

export const getSeenModelIds = (provider) => discoveryKv.get(seenKey(provider), []);
export const saveDiscoveryRun = (run) => discoveryKv.set("lastRun", run);

export async function getDiscoveryRun() {
  const db = await getAdapter();
  return {
    ...discoveryKv.read(db, "lastRun", { lastRun: null, providers: {}, lastError: null }),
    recentAdditions: discoveryKv.read(db, "recentAdditions", []),
  };
}

// Called by the custom model insert transaction. A deleted model is never
// rediscovered, even if the server stopped immediately after committing it.
export function recordDiscoveredModel(db, { provider, providerAlias, id, at }) {
  const seen = discoveryKv.read(db, seenKey(provider), []);
  if (seen.includes(id) || disabledKv.read(db, providerAlias, []).includes(id)) return false;
  discoveryKv.write(db, seenKey(provider), [...seen, id]);

  const recent = discoveryKv.read(db, "recentAdditions", []);
  discoveryKv.write(db, "recentAdditions", [{ provider, id, at }, ...recent].slice(0, 200));
  const event = createAuditRow({
    actorRole: "system", actor: "system", action: "model.discovery.add", target: redactLogValue(`${providerAlias}/${id}`),
    result: "success", ip: null, detail: { provider },
  });
  writeAuditEntry(db, event);
  streamAuditEntry(event);
}

export async function recordDiscoveryFlood(provider, ids, at) {
  const db = await getAdapter();
  return db.transaction(() => {
    const seen = new Set(discoveryKv.read(db, seenKey(provider), []));
    const fresh = ids.filter((id) => !seen.has(id));
    if (!fresh.length) return 0;
    discoveryKv.write(db, seenKey(provider), [...seen, ...fresh]);
    writeInboxNotice(db, {
      type: NOTICE_TYPE, target: "",
      label: `${fresh.length} new models available on ${provider}, add from the provider page`, at,
    });
    return fresh.length;
  });
}

export async function notifyDiscoveryAdditions(additions, at) {
  if (!additions.length) return;
  const sample = additions.slice(0, 3).map(({ providerAlias, id }) => `${providerAlias}/${id}`).join(", ");
  const count = additions.length;
  writeInboxNotice(await getAdapter(), {
    type: NOTICE_TYPE, target: "", at,
    label: `${count} new ${count === 1 ? "model" : "models"} added: ${sample}${count > 3 ? ", …" : ""}`,
  });
}
