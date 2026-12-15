const migration = {
  version: 12,
  name: "key-blocked-providers",
  up(db) {
    const columns = new Set(db.all("PRAGMA table_info(apiKeys)").map(column => column.name));
    if (!columns.has("blockedProviders")) db.exec("ALTER TABLE apiKeys ADD COLUMN blockedProviders TEXT");
  },
};

export default migration;
