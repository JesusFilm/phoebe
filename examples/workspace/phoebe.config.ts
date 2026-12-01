import type { PhoebeUserConfig } from "phoebe-agent";

const config: Pick<PhoebeUserConfig, "engine" | "workspace"> = {
  engine: { source: "github", ref: "v0.1.0" },

  workspace: { depth: 1 },
};

export default config;
