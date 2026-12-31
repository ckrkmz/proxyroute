import { TABLES, buildCreateTableSql } from "../schema.js";

const tariffHistoryMigration = {
  version: 19,
  name: "tariff-history",
  up(db) {
    for (const name of ["tariffSourceState", "tariffVersions", "tariffCurrent"]) {
      const table = TABLES[name];
      db.exec(buildCreateTableSql(name, table));
      for (const index of table.indexes || []) db.exec(index);
    }
  },
};

export default tariffHistoryMigration;
