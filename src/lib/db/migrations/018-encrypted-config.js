import { readProviderKey } from "../helpers/providerEncryption.js";
import { transformConfig } from "../helpers/privateConfig.js";

export default {
  version: 18,
  name: "encrypted-private-configuration",
  up(db) {
    transformConfig(db, null, readProviderKey(db));
  },
};
