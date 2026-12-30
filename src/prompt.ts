import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { REVIEWS_FAILURE_HEADING, type PhoebeConfig } from "./config-schema.ts";
import { FREE_TITLES, titlePromptArgs, type TitleConvention } from "./pr-title.ts";

export type PromptArgs = Record<string, string>;

function promptFilePath(promptPath: string, runtimeRoot: string): string {
  return isAbsolute(promptPath) ? promptPath : resolve(runtimeRoot, promptPath);
}

function isLoadablePromptFile(absolute: string): boolean {
  try {
    return statSync(absolute).isFile();
  } catch {
    return false;
  }
}

/**
 * Boot-time check that every prompt this tenant can dispatch names a file the
 * engine could load.
 *
 * Prompt loading is otherwise fail-at-use: a tenant whose asset dir is missing
 * one kind boots clean, polls happily, and only dies weeks later when the first
 * unit of that kind is dispatched — a hand-copied asset dir that never received
 * `research-prompt.md` stayed broken for months that way (#164). Called once at
 * engine startup, this turns that into a startup failure naming the tenant and
 * every missing kind at once.
 *
 * `kinds` is the scheduled work order paired with each kind's definition-owned
 * `promptFile` (#303) — built-in and custom kinds check identically. Scoped to
 * `workOrder`, because that is what makes it a *caught* failure rather than a
 * new one: a kind the tenant dropped is never dispatched, so its prompt being
 * absent breaks nothing and must not refuse a boot.
 *
 * Being a loadable file is the whole rule — an entry is free to point outside
 * the runtime root (`../prompts/…` is how a `configDir` tenant reaches its
 * repo's own prompts instead of duplicating them), and absolute entries are
 * checked as-is.
 */
export function assertPromptFilesExist(opts: {
  repoSlug: string;
  runtimeRoot: string;
  kinds: ReadonlyArray<{ name: string; promptFile: string }>;
}): void {
  const { repoSlug, runtimeRoot, kinds } = opts;
  const missing: string[] = [];
  for (const kind of kinds) {
    const absolute = promptFilePath(kind.promptFile, runtimeRoot);
    if (!isLoadablePromptFile(absolute)) {
      missing.push(`  ${kind.name}: ${kind.promptFile} → ${absolute}`);
    }
  }
  if (missing.length === 0) return;
  throw new Error(
    `Tenant ${repoSlug} is missing ${missing.length} prompt file(s), resolved from ` +
      `runtime root ${runtimeRoot}:\n${missing.join("\n")}\n` +
      `Add the file(s), or point the kind's prompt path (a built-in's \`promptFiles\` ` +
      `key, or a custom kind's \`promptFile\`) at a readable file.`,
  );
}

/**
 * Resolve a `promptFiles.*` path against the runtime root. Absolute paths are
 * used as-is; relative paths join to `runtimeRoot`. Throws when the file is
 * missing — never falls back into the installed package tree.
 */
export function resolvePromptFile(promptPath: string, runtimeRoot: string): string {
  const absolute = promptFilePath(promptPath, runtimeRoot);
  if (!isLoadablePromptFile(absolute)) {
    throw new Error(
      `Could not find prompt file ${promptPath} (resolved to ${absolute} from runtime root ${runtimeRoot})`,
    );
  }
  return absolute;
}

/** Read a prompt template from a path relative to (or absolute under) the runtime root. */
export function loadPromptTemplate(promptPath: string, runtimeRoot: string): string {
  return readFileSync(resolvePromptFile(promptPath, runtimeRoot), "utf8");
}

/**
 * The standard placeholder set every default prompt template can reference —
 * derived once per run from the resolved config so callers can retarget the
 * toolchain by editing `phoebe.config.ts` alone. Per-callsite args
 * (`ISSUE_NUMBER`, `PR_NUMBER`, …) are merged on top by `runAgentInWorktree`.
 * `titles` is the repository's PR title rule, which fills `PR_TITLE_RULES`,
 * `COMMIT_RULES` and `COMMIT_PREFIX` (see `titlePromptArgs`).
 */
export function buildDefaultPromptArgs(
  config: PhoebeConfig,
  titles: TitleConvention = FREE_TITLES,
): PromptArgs {
  return {
    ...titlePromptArgs(titles),
    INSTALL_COMMAND: config.installCommand,
    CHECK_COMMAND: config.checkCommand,
    TEST_COMMAND: config.testCommand,
    READY_COMMAND: config.readyCommand,
    DEFAULT_BRANCH: config.defaultBranch,
    BASE_BRANCH: config.defaultBranch,
    BRANCH_PREFIX: config.branchPrefix,
    READY_LABEL: config.readyLabel,
    RESEARCH_LABEL: config.researchLabel,
    PROCESSING_LABEL: config.processingLabel,
    REVIEWS_SUCCESS_HEADING: config.reviewsSuccessHeading,
    REVIEWS_FAILURE_HEADING,
  };
}

const SHELL_BLOCK_MARKER = "\x01";

const SHELL_BLOCK_PATTERN = /!`([^`]+)`/g;
const MARKED_SHELL_BLOCK_PATTERN = new RegExp(`!${SHELL_BLOCK_MARKER}\`([^\`]+)\``, "g");
const PLACEHOLDER_PATTERN = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/** The commands of the shell blocks a template holds, in order. */
export function shellBlocksIn(template: string): string[] {
  return [...template.matchAll(SHELL_BLOCK_PATTERN)].map((match) => match[1]!);
}

/** The names of the `{{KEY}}` placeholders in `text`. */
export function placeholdersIn(text: string): Set<string> {
  return new Set([...text.matchAll(PLACEHOLDER_PATTERN)].map((match) => match[1]!));
}

/**
 * Mark the template's own shell blocks, then fill its placeholders. Only a
 * marked block runs, so the marker is stripped from every value: a value that
 * carried one could pass its own text off as a block of the template.
 */
export function substitutePromptArgs(template: string, args: PromptArgs): string {
  const marked = template.replace(SHELL_BLOCK_PATTERN, (_m, cmd: string) => {
    return `!${SHELL_BLOCK_MARKER}\`${cmd}\``;
  });
  return marked.replace(PLACEHOLDER_PATTERN, (match, key: string) => {
    const value = args[key];
    if (value === undefined) {
      throw new Error(`Prompt placeholder {{${key}}} has no value.`);
    }
    return value.replaceAll(SHELL_BLOCK_MARKER, "");
  });
}

/** Runs one prompt `!` command and returns its stdout; `signal` interrupts it. */
export type PromptShell = (command: string, signal?: AbortSignal) => string | Promise<string>;

/**
 * Execute marked shell blocks one at a time, in template order, and splice
 * their trimmed stdout into the prompt. Rejects with the abort reason before
 * starting a block once `signal` has aborted.
 */
export async function expandShellBlocks(
  prompt: string,
  execShell: PromptShell,
  signal?: AbortSignal,
): Promise<string> {
  let expanded = "";
  let consumed = 0;
  for (const match of prompt.matchAll(MARKED_SHELL_BLOCK_PATTERN)) {
    signal?.throwIfAborted();
    const output = await execShell(match[1]!, signal);
    expanded += prompt.slice(consumed, match.index) + output.trimEnd();
    consumed = match.index + match[0].length;
  }
  return (expanded + prompt.slice(consumed)).replaceAll(SHELL_BLOCK_MARKER, "");
}

export async function renderPrompt(
  template: string,
  args: PromptArgs,
  execShell: PromptShell,
  signal?: AbortSignal,
): Promise<string> {
  return await expandShellBlocks(substitutePromptArgs(template, args), execShell, signal);
}
