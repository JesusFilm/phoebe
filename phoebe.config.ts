import type { PhoebeUserConfig } from "./src/config-schema.ts";

const config: Pick<PhoebeUserConfig, "configDir"> = { configDir: ".phoebe" };

export default config;
