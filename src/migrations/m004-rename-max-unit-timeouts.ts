import {
  ConfigRefusal,
  editConfigGetField,
  editConfigRemoveField,
  editConfigSetField,
} from "../config-handle.ts";
import type { Migration } from "../migrate.ts";

const CONFIG_REL_PATH = "phoebe.config.ts";
const OLD_KEY = "maxUnitTimeouts";
const NEW_KEY = "maxUnproductiveRuns";

type DetectData = { content: string; value: number; removeOnly: boolean };

export const renameMaxUnitTimeoutsMigration: Migration = {
  id: "rename-max-unit-timeouts",
  title: "Rename maxUnitTimeouts to maxUnproductiveRuns",
  appliesTo: ["solo-root", "workspace-root", "tenant"] as const,

  detect(_dir, readFile) {
    const content = readFile(CONFIG_REL_PATH);
    if (content === null) return null;

    const newField = editConfigGetField(content, NEW_KEY);
    const oldField = editConfigGetField(content, OLD_KEY);

    if (newField.ok && newField.found) {
      if (!oldField.ok || !oldField.found) return null;
      const oldValue = oldField.literal === undefined ? NaN : (oldField.literal as number);
      return { content, value: oldValue, removeOnly: true } satisfies DetectData;
    }

    if (!oldField.ok || !oldField.found) return null;

    if (oldField.literal === undefined) {
      return { content, value: NaN, removeOnly: false } satisfies DetectData;
    }

    return { content, value: oldField.literal as number, removeOnly: false } satisfies DetectData;
  },

  describe(data) {
    const { value, removeOnly } = data as DetectData;
    if (removeOnly) {
      if (Number.isNaN(value)) {
        return `remove deprecated ${OLD_KEY} (manual — non-literal value; ${NEW_KEY} already present)`;
      }
      return `remove deprecated ${OLD_KEY}: ${String(value)} (${NEW_KEY} already present)`;
    }
    if (Number.isNaN(value)) {
      return `rename ${OLD_KEY} to ${NEW_KEY} (manual — non-literal value)`;
    }
    return `rename ${OLD_KEY}: ${String(value)} to ${NEW_KEY}: ${String(value)}`;
  },

  apply(_dir, data, _readFile) {
    const { content, value, removeOnly } = data as DetectData;

    if (Number.isNaN(value)) {
      const message = removeOnly
        ? `In ${CONFIG_REL_PATH}, remove the deprecated \`${OLD_KEY}\` field by hand (\`${NEW_KEY}\` already present).`
        : `In ${CONFIG_REL_PATH}, rename \`${OLD_KEY}\` to \`${NEW_KEY}\` by hand.`;
      return new ConfigRefusal(message);
    }

    const removed = editConfigRemoveField(content, OLD_KEY);
    if (!removed.ok) {
      return new ConfigRefusal(
        `In ${CONFIG_REL_PATH}, remove the deprecated \`${OLD_KEY}\` field by hand ` +
          `(could not remove automatically: ${removed.reason}).`,
      );
    }

    if (removeOnly) {
      return { [CONFIG_REL_PATH]: removed.content };
    }

    const set = editConfigSetField(removed.content, NEW_KEY, value);
    if (!set.ok) {
      return new ConfigRefusal(
        `In ${CONFIG_REL_PATH}, rename \`${OLD_KEY}\` to \`${NEW_KEY}\` by hand ` +
          `(could not insert new field: ${set.reason}).`,
      );
    }

    return { [CONFIG_REL_PATH]: set.content };
  },
};

export default renameMaxUnitTimeoutsMigration;
