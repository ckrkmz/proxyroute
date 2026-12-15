import { getAdapter } from "../driver.js";

export async function recordVideoJob({ requestId, apiKeyId, provider, model, connectionId }) {
  const db = await getAdapter();
  db.run(`INSERT INTO videoJobs (requestId, apiKeyId, provider, model, connectionId)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT (provider, connectionId, requestId) DO NOTHING`,
  [requestId, apiKeyId, provider, model, connectionId]);
  // Upstream idempotency can return an existing job. Never change its owner or model.
  const job = db.get(`SELECT apiKeyId, model FROM videoJobs WHERE provider = ? AND connectionId = ? AND requestId = ?`,
    [provider, connectionId, requestId]);
  return job?.apiKeyId === apiKeyId && job.model === model;
}

export async function getOwnedVideoJob(requestId, apiKeyId) {
  const db = await getAdapter();
  const jobs = db.all(`SELECT provider, model, connectionId FROM videoJobs WHERE apiKeyId = ? AND requestId = ? LIMIT 2`,
    [apiKeyId, requestId]);
  return jobs.length === 1 ? jobs[0] : null;
}
