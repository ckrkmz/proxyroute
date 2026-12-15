const migration = {
  version: 14,
  name: "key-access-program",
  up(db) {
    const columns = db.all("PRAGMA table_info(apiKeys)");
    if (!columns.some(column => column.name === "accessProgram")) {
      db.exec("ALTER TABLE apiKeys ADD COLUMN accessProgram TEXT");
    }
  },
};

export default migration;
