const migration = {
  version: 13,
  name: "request-body-expiry-index",
  up(db) {
    // Create after 008, which adds bodyExpiresAt to older request detail tables.
    db.exec(`CREATE INDEX IF NOT EXISTS idx_rd_body_expiry
      ON requestDetails(bodyExpiresAt) WHERE bodyExpiresAt IS NOT NULL`);
  },
};

export default migration;
