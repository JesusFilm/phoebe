import { dirname, resolve } from "node:path";
import { issuesPipelineConfig } from "../../src/bench-run.ts";
import { resolveConfig } from "../../src/config-schema.ts";
import { loadUserConfig } from "../../src/load-config.ts";
import { selectProviderForKind } from "../../src/provider-selection.ts";
import type { TreeSettings } from "./sides.ts";

const configPath = process.argv[2];
if (configPath === undefined) {
  process.stderr.write("usage: read-settings.ts <configPath>\n");
  process.exit(2);
}
const user = await loadUserConfig(resolve(configPath));
const assetDir = resolve(dirname(resolve(configPath)), user.configDir ?? ".");
const config = issuesPipelineConfig(
  resolveConfig(user, { dataBase: dirname(resolve(configPath)) }),
);
const selection = selectProviderForKind({ kind: "issues", env: {}, config });
const settings: TreeSettings = {
  provider: selection.provider,
  model: selection.model,
  effort: selection.effort ?? null,
  promptFile: resolve(assetDir, config.promptFiles.issue),
};
process.stdout.write(`${JSON.stringify(settings)}\n`);
