import { TABLES, buildCreateTableSql } from "../schema.js";

const migration = {
  version: 16,
  name: "revoked-sessions",
  up(db) {
    db.exec(buildCreateTableSql("revokedSessions", TABLES.revokedSessions));
    for (const sql of TABLES.revokedSessions.indexes) db.exec(sql);
  },
};

export default migration;
