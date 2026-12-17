import { migrateProviders } from "../helpers/providerEncryption.js";

export default { version: 17, name: "encrypted-provider-credentials", up: migrateProviders };
