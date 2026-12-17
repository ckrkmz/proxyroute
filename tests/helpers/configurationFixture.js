import { randomBytes } from "node:crypto";
import { openConfiguration } from "@/lib/db/helpers/configurationBackup.js";

export async function configurationFixture(repository) {
  const password = randomBytes(32).toString("hex");
  return openConfiguration(password, await repository.exportDb(password));
}
