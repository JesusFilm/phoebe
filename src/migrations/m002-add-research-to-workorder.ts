import {
  ConfigRefusal,
  REASON_WORKORDER_NOT_FOUND,
  configHandle,
  editConfigAppendWorkKind,
  workKindInstruction,
} from "../config-handle.ts";
import type { Migration } from "../migrate.ts";

const KIND = "research";
const CONFIG_REL_PATH = "phoebe.config.ts";

export const addResearchToWorkOrderMigration: Migration = {
  id: "add-research-to-workorder",
  title: 'Add "research" to workOrder',
  appliesTo: ["solo-root", "workspace-root", "tenant"] as const,

  detect(_dir, readFile) {
    const content = readFile(CONFIG_REL_PATH);
    if (content === null) return null;

    const probe = editConfigAppendWorkKind(content, KIND);
    if (!probe.ok && probe.reason === REASON_WORKORDER_NOT_FOUND) return null;
    if (probe.ok && probe.content === content) return null;

    return content;
  },

  describe() {
    return `add "${KIND}" to the workOrder array`;
  },

  apply(_dir, data, _readFile) {
    const content = data as string;
    const result = configHandle.appendWorkKind(content, KIND);
    if (result.ok) {
      return { [CONFIG_REL_PATH]: result.content };
    }
    return new ConfigRefusal(
      `${workKindInstruction(KIND)} (could not rewrite automatically: ${result.reason})`,
    );
  },
};

export default addResearchToWorkOrderMigration;
