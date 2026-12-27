/** A value flag matched at one argv position: its value, and how many words it ate. */
export type FlagMatch = { value: string; consumed: 1 | 2 };

type ValueFlagSpec = {
  long: string;
  short?: string;
  requirement: string;
};

function matchValueFlag(
  spec: ValueFlagSpec,
  argv: readonly string[],
  index: number,
): FlagMatch | undefined {
  const arg = argv[index];
  if (arg === undefined) return undefined;
  if (arg === spec.long || (spec.short !== undefined && arg === spec.short)) {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("-")) {
      throw new Error(`\`${arg}\` requires ${spec.requirement}.`);
    }
    return { value: next, consumed: 2 };
  }
  const inline = `${spec.long}=`;
  if (arg.startsWith(inline)) {
    const value = arg.slice(inline.length);
    if (value.length === 0) throw new Error(`\`${arg}\` requires ${spec.requirement}.`);
    return { value, consumed: 1 };
  }
  return undefined;
}

const CONFIG_FLAG: ValueFlagSpec = {
  long: "--config",
  short: "-c",
  requirement: "a path argument (e.g. `--config phoebe.config.ts`)",
};

const PIPELINE_FLAG: ValueFlagSpec = {
  long: "--pipeline",
  requirement: "a pipeline name (e.g. `--pipeline work`)",
};

const LABEL_FLAG: ValueFlagSpec = {
  long: "--label",
  requirement: "a name (e.g. `--label laptop`)",
};

/** `--config <path>` / `-c <path>` / `--config=<path>` at `argv[index]`. */
export function matchConfigFlag(argv: readonly string[], index: number): FlagMatch | undefined {
  return matchValueFlag(CONFIG_FLAG, argv, index);
}

/** `--pipeline <name>` / `--pipeline=<name>` at `argv[index]`. */
export function matchPipelineFlag(argv: readonly string[], index: number): FlagMatch | undefined {
  return matchValueFlag(PIPELINE_FLAG, argv, index);
}

/** `--label <name>` / `--label=<name>` at `argv[index]`. */
export function matchLabelFlag(argv: readonly string[], index: number): FlagMatch | undefined {
  return matchValueFlag(LABEL_FLAG, argv, index);
}
