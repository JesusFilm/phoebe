import {
  DEFAULT_PIPELINE_NAME,
  PROMPT_FILE_KEY_BY_KIND,
  resolveConfig,
  type PhoebeUserConfig,
  type WorkKindsField,
} from "../config-schema.ts";
import {
  ConfigRefusal,
  editConfigGetField,
  editConfigListKeys,
  editConfigMoveField,
  editConfigRemoveField,
} from "../config-handle.ts";
import type { Migration, MigrationVerifyContext } from "../migrate.ts";
import { selectPipeline } from "../pipeline.ts";

const CONFIG_REL_PATH = "phoebe.config.ts";

const MOVES = [
  { field: "workOrder", to: [DEFAULT_PIPELINE_NAME, "order"] },
  { field: "workKinds", to: [DEFAULT_PIPELINE_NAME, "kinds"] },
] as const;

const KIND_BY_PROMPT_KEY: Record<string, string> = Object.fromEntries(
  Object.entries(PROMPT_FILE_KEY_BY_KIND).map(([kind, key]) => [key, kind]),
);

/**
 * The instruction an operator gets when the config is too dynamic to rewrite.
 * It names the whole shape rather than one field, because a config that
 * refuses on one of the three has to be moved as a unit to stay coherent.
 */
export const PIPELINES_WORK_INSTRUCTION =
  `In ${CONFIG_REL_PATH}, move \`workOrder\` to \`pipelines.work.order\`, \`workKinds\` to ` +
  `\`pipelines.work.kinds\`, and each \`promptFiles.<key>\` to ` +
  `\`pipelines.work.kinds.<kind>.promptFile\` by hand ` +
  `(issue → issues, conflict → conflicts, checks → checks, reviews → reviews, ` +
  `research → research). The old fields keep working until you do.`;

type DetectData = {
  content: string;
  fields: string[];
  promptKeys: string[];
};

function refuse(why: string): ConfigRefusal {
  return new ConfigRefusal(`${PIPELINES_WORK_INSTRUCTION} (automatic move declined: ${why})`);
}

function tuningOnly(kinds: WorkKindsField): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, block] of Object.entries(kinds)) {
    if (name === "custom" || typeof block !== "object" || block === null) {
      out[name] = block;
      continue;
    }
    const { promptFile: _promptFile, ...rest } = block as Record<string, unknown>;
    if (Object.keys(rest).length > 0) out[name] = rest;
  }
  return out;
}

function stable(value: unknown): string {
  return JSON.stringify(value, (_key, val: unknown) => {
    if (typeof val !== "object" || val === null || Array.isArray(val)) return val;
    const record = val as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((k) => [k, record[k]]),
    );
  });
}

function workResolution(user: PhoebeUserConfig): {
  order: readonly string[];
  kinds: string;
  promptFiles: string;
} {
  const pipeline = selectPipeline(resolveConfig(user), DEFAULT_PIPELINE_NAME);
  return {
    order: pipeline.workOrder,
    kinds: stable(tuningOnly(pipeline.workKinds)),
    promptFiles: stable(pipeline.promptFiles),
  };
}

export const pipelinesWorkBlockMigration: Migration = {
  id: "pipelines-work-block",
  title: "Move workOrder, workKinds and promptFiles into pipelines.work",
  appliesTo: ["tenant"] as const,

  detect(_dir, readFile) {
    const content = readFile(CONFIG_REL_PATH);
    if (content === null) return null;

    const fields = ["workOrder", "workKinds", "promptFiles"].filter((key) => {
      const field = editConfigGetField(content, key);
      return field.ok && field.found;
    });
    if (fields.length === 0) return null;

    const promptFiles = editConfigListKeys(content, ["promptFiles"]);
    const promptKeys = promptFiles.ok && promptFiles.found ? promptFiles.keys : [];
    return { content, fields, promptKeys } satisfies DetectData;
  },

  describe(data) {
    const { fields, promptKeys } = data as DetectData;
    const parts: string[] = fields
      .filter((field) => field !== "promptFiles")
      .map((field) =>
        field === "workOrder"
          ? "workOrder → pipelines.work.order"
          : "workKinds → pipelines.work.kinds",
      );
    for (const key of promptKeys) {
      const kind = KIND_BY_PROMPT_KEY[key] ?? key;
      parts.push(`promptFiles.${key} → pipelines.work.kinds.${kind}.promptFile`);
    }
    return `move ${parts.join(", ")}`;
  },

  apply(_dir, data, _readFile) {
    const { content, fields, promptKeys } = data as DetectData;
    let next = content;

    for (const { field, to } of MOVES) {
      if (!fields.includes(field)) continue;
      const moved = editConfigMoveField(next, [field], ["pipelines", ...to]);
      if (!moved.ok) return refuse(moved.reason);
      next = moved.content;
    }

    for (const key of promptKeys) {
      const kind = KIND_BY_PROMPT_KEY[key];
      if (kind === undefined) {
        return refuse(`\`promptFiles.${key}\` names no built-in work kind`);
      }
      const moved = editConfigMoveField(
        next,
        ["promptFiles", key],
        ["pipelines", DEFAULT_PIPELINE_NAME, "kinds", kind, "promptFile"],
      );
      if (!moved.ok) return refuse(moved.reason);
      next = moved.content;
    }

    if (fields.includes("promptFiles")) {
      const removed = editConfigRemoveField(next, "promptFiles");
      if (!removed.ok) return refuse(removed.reason);
      next = removed.content;
    }

    return { [CONFIG_REL_PATH]: next };
  },

  async verify(ctx: MigrationVerifyContext) {
    const { content } = ctx.data as DetectData;
    const resolveSide = async (label: string, source?: string) => {
      const user = await ctx.loadConfig(source);
      try {
        return workResolution(user);
      } catch (err) {
        throw new Error(
          `the config ${label} does not resolve: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    };
    const before = await resolveSide("as it was before the move", content);
    const after = await resolveSide("as the move left it");

    const mismatch = (what: string, from: unknown, to: unknown): never => {
      throw new Error(
        `the move changed what this tenant runs — ${what} was ${JSON.stringify(from)}, ` +
          `is now ${JSON.stringify(to)}`,
      );
    };
    if (stable(before.order) !== stable(after.order)) {
      mismatch("pipelines.work.order", before.order, after.order);
    }
    if (before.kinds !== after.kinds) {
      mismatch("pipelines.work.kinds", before.kinds, after.kinds);
    }
    if (before.promptFiles !== after.promptFiles) {
      mismatch("the resolved prompt paths", before.promptFiles, after.promptFiles);
    }
  },
};

export default pipelinesWorkBlockMigration;
