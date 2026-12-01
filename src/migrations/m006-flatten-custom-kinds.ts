import { customKindEntries } from "../config-schema.ts";
import {
  ConfigRefusal,
  editConfigListKeys,
  editConfigMoveField,
  editConfigRemoveFieldAt,
} from "../config-handle.ts";
import type { Migration, MigrationVerifyContext } from "../migrate.ts";

const CONFIG_REL_PATH = "phoebe.config.ts";

/**
 * The instruction an operator gets when the config is too dynamic (or too
 * entangled) to rewrite automatically.
 */
export const FLATTEN_CUSTOM_INSTRUCTION =
  `In ${CONFIG_REL_PATH}, move each \`custom.<name>\` entry up one level, directly into the ` +
  `\`kinds\` (or \`workKinds\`) block that held \`custom\`, then delete the empty \`custom\` ` +
  `block. Inside a \`{ module, options }\` entry, rename \`module\` to \`path\` and move ` +
  `each \`options.<key>\` up beside it, deleting the empty \`options\` — a kind's options ` +
  `are the block's own root fields now. If a sibling block tunes a custom kind, fold its ` +
  `knobs in the same way. The engine refuses to boot until this is done.`;

type CustomBlock = {
  base: string[];
  names: string[];
};

type DetectData = {
  content: string;
  blocks: CustomBlock[];
};

function refuse(why: string): ConfigRefusal {
  return new ConfigRefusal(`${FLATTEN_CUSTOM_INSTRUCTION} (automatic move declined: ${why})`);
}

function customBlockAt(content: string, base: string[]): CustomBlock | ConfigRefusal | null {
  const listed = editConfigListKeys(content, [...base, "custom"]);
  if (!listed.ok) return refuse(listed.reason);
  if (!listed.found) return null;
  return { base, names: listed.keys };
}

export const flattenCustomKindsMigration: Migration = {
  id: "flatten-custom-kinds",
  title: "Flatten custom work-kind declarations into their kinds block",
  appliesTo: ["tenant"] as const,

  detect(_dir, readFile) {
    const content = readFile(CONFIG_REL_PATH);
    if (content === null) return null;

    const bases: string[][] = [["workKinds"]];
    const pipelines = editConfigListKeys(content, ["pipelines"]);
    if (pipelines.ok && pipelines.found) {
      for (const name of pipelines.keys) bases.push(["pipelines", name, "kinds"]);
    }

    const blocks: CustomBlock[] = [];
    for (const base of bases) {
      const block = customBlockAt(content, base);
      if (block instanceof ConfigRefusal) return { content, blocks: [{ base, names: [] }] };
      if (block !== null) blocks.push(block);
    }
    if (blocks.length === 0) return null;
    return { content, blocks } satisfies DetectData;
  },

  describe(data) {
    const { blocks } = data as DetectData;
    return `flatten ${blocks
      .map(
        (block) =>
          `\`${[...block.base, "custom"].join(".")}\` (${block.names.join(", ") || "unreadable"})`,
      )
      .join(", ")}`;
  },

  apply(_dir, data, _readFile) {
    const { content, blocks } = data as DetectData;
    let next = content;

    for (const block of blocks) {
      const found = customBlockAt(next, block.base);
      if (found instanceof ConfigRefusal) return found;
      if (found === null) continue;
      for (const name of found.names) {
        const moved = editConfigMoveField(
          next,
          [...block.base, "custom", name],
          [...block.base, name],
        );
        if (!moved.ok) return refuse(moved.reason);
        next = moved.content;
      }
      const removed = editConfigRemoveFieldAt(next, [...block.base, "custom"]);
      if (!removed.ok) return refuse(removed.reason);
      next = removed.content;

      for (const name of found.names) {
        const entryKeys = editConfigListKeys(next, [...block.base, name]);
        if (!entryKeys.ok || !entryKeys.found) continue;
        if (entryKeys.keys.includes("module")) {
          const renamed = editConfigMoveField(
            next,
            [...block.base, name, "module"],
            [...block.base, name, "path"],
          );
          if (!renamed.ok) return refuse(renamed.reason);
          next = renamed.content;
        }
        if (!entryKeys.keys.includes("options")) continue;
        const optionsPath = [...block.base, name, "options"];
        const optionKeys = editConfigListKeys(next, optionsPath);
        if (!optionKeys.ok) return refuse(optionKeys.reason);
        if (!optionKeys.found) continue;
        for (const key of optionKeys.keys) {
          const lifted = editConfigMoveField(
            next,
            [...optionsPath, key],
            [...block.base, name, key],
          );
          if (!lifted.ok) return refuse(lifted.reason);
          next = lifted.content;
        }
        const dropped = editConfigRemoveFieldAt(next, optionsPath);
        if (!dropped.ok) return refuse(dropped.reason);
        next = dropped.content;
      }
    }

    return { [CONFIG_REL_PATH]: next };
  },

  async verify(ctx: MigrationVerifyContext) {
    const { blocks } = ctx.data as DetectData;
    const user = await ctx.loadConfig();

    for (const block of blocks) {
      const kinds =
        block.base[0] === "workKinds" ? user.workKinds : user.pipelines?.[block.base[1]!]?.kinds;
      const declared = Object.keys(customKindEntries(kinds));
      const missing = block.names.filter((name) => !declared.includes(name));
      if (missing.length > 0) {
        throw new Error(
          `the flattened \`${block.base.join(".")}\` no longer declares ` +
            `${missing.map((name) => `"${name}"`).join(", ")}`,
        );
      }
    }
  },
};

export default flattenCustomKindsMigration;
