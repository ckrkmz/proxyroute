import { TABLES, buildCreateTableSql } from "../schema.js";

const migration = {
  version: 15,
  name: "video-jobs",
  up(db) {
    db.exec(buildCreateTableSql("videoJobs", TABLES.videoJobs));
    for (const sql of TABLES.videoJobs.indexes) db.exec(sql);
  },
};

export default migration;
