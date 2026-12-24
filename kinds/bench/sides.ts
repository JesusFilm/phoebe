import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import { buildAgentEnv, providerKeyNames } from "../../src/agent-env.ts";
import { isGitHubCredentialKey } from "../../src/agent-env.ts";
import type { PhoebeConfig, ProviderName } from "../../src/config-schema.ts";
import type { GitRunner } from "../../src/git-model.ts";
import { changedGuidance } from "../../src/guidance.ts";
import { loadPromptTemplate } from "../../src/prompt.ts";

/** The child script that evaluates one config. */
export const READ_SETTINGS_SCRIPT = join(import.meta.dirname, "read-settings.ts");

const SETTINGS_TIMEOUT_MS = 120_000;

/** What the child hands back: the `issues` settings a tree's config resolves to. */
export type TreeSettings = {
  provider: string;
  model: string;
  /** `null` passes no effort flag. */
  effort: string | null;
  /** Absolute, inside the tree unless the config named an absolute path. */
  promptFile: string;
};

export type IssuesSettings = Omit<TreeSettings, "promptFile">;

/** One side of the comparison. */
export type Side = {
  sha: string;
  /** `null` when the tree tracks no governing config: the deployment's own settings stand. */
  settings: IssuesSettings | null;
  prompt: {
    text: string;
    /** Where it was read: `<path>` in the tree, or the deployment's file. */
    path: string;
    fromTree: boolean;
  };
};

/** How the two sides' guidance compares, as repository paths. */
export type GuidanceComparison = {
  /** The paths that differ between the two sides. */
  differs: string[];
  /** The paths of those the default branch changed after the PR's merge base. */
  behind: string[];
};

/** Both sides of the comparison. */
export type Sides = { main: Side; pr: Side; guidance: GuidanceComparison };

/**
 * The env the config evaluation runs under: the agent's allowlist with every
 * GitHub credential and every provider key taken out, and a HOME of its own so
 * no on-disk login is in reach. Evaluating a config needs neither.
 */
export function settingsChildEnv(opts: {
  parentEnv: NodeJS.ProcessEnv;
  providerEnv: PhoebeConfig["providerEnv"];
  home: string;
}): Record<string, string> {
  const parentEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(opts.parentEnv)) {
    if (!isGitHubCredentialKey(key)) parentEnv[key] = value;
  }
  const providers = Object.keys(opts.providerEnv) as ProviderName[];
  const env = buildAgentEnv({
    parentEnv,
    provider: providers[0]!,
    providerEnv: opts.providerEnv,
  });
  for (const key of providerKeyNames(opts.providerEnv)) delete env[key];
  for (const key of Object.keys(env)) if (isGitHubCredentialKey(key)) delete env[key];
  return {
    ...env,
    HOME: opts.home,
    XDG_CONFIG_HOME: join(opts.home, ".config"),
    GH_CONFIG_DIR: join(opts.home, ".config", "gh"),
    GIT_CONFIG_GLOBAL: join(opts.home, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
}

/** Run the child once. A seam, so a test can see the env without spawning. */
export type RunSettingsChild = (opts: {
  script: string;
  configPath: string;
  cwd: string;
  env: Record<string, string>;
}) => { status: number | null; stdout: string; stderr: string };

export const defaultRunSettingsChild: RunSettingsChild = (opts) => {
  const result = spawnSync(process.execPath, ["--no-warnings", opts.script, opts.configPath], {
    cwd: opts.cwd,
    env: opts.env,
    encoding: "utf8",
    timeout: SETTINGS_TIMEOUT_MS,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.error === undefined ? (result.stderr ?? "") : String(result.error),
  };
};

/** Read the child's one line of JSON, refusing anything else. */
export function parseTreeSettings(text: string, where: string): TreeSettings {
  let raw: unknown;
  try {
    raw = JSON.parse(text.trim());
  } catch {
    throw new Error(`${where}: the settings read printed something other than JSON.`);
  }
  const value = raw as Record<string, unknown> | null;
  const field = (key: string): string => {
    const found = value?.[key];
    if (typeof found !== "string" || found === "") {
      throw new Error(`${where}: the settings read gave no \`${key}\`.`);
    }
    return found;
  };
  const provider = field("provider");
  const model = field("model");
  const promptFile = field("promptFile");
  const effort = value?.["effort"];
  if (effort !== null && typeof effort !== "string") {
    throw new Error(`${where}: the settings read gave an \`effort\` that is not a string.`);
  }
  return { provider, model, effort, promptFile };
}

/** Whether two sides' settings would run the agent differently. */
export function settingsDiffer(a: IssuesSettings | null, b: IssuesSettings | null): boolean {
  if (a === null || b === null) return false;
  return a.provider !== b.provider || a.model !== b.model || a.effort !== b.effort;
}

function underPrefix(prefix: string, path: string): string | null {
  if (isAbsolute(path)) return null;
  const joined = posix.normalize(posix.join(prefix, path.split(sep).join("/")));
  if (joined === ".." || joined.startsWith("../") || joined === ".") return null;
  return joined;
}

function compareGuidance(opts: {
  git: GitRunner;
  hub: string;
  mainSha: string;
  prSha: string;
  log: (line: string) => void;
}): GuidanceComparison {
  const { git, hub, mainSha, prSha } = opts;
  const differs = changedGuidance({ git, repoDir: hub, from: mainSha, to: prSha });
  if (differs.length === 0) return { differs, behind: [] };
  let mergeBase: string;
  try {
    mergeBase = git(["merge-base", mainSha, prSha], { cwd: hub, stdio: "pipe" }).trim();
  } catch {
    opts.log(
      "the PR shares no history with the default branch, so it is not checked for being behind.",
    );
    return { differs, behind: [] };
  }
  const moved = new Set(changedGuidance({ git, repoDir: hub, from: mergeBase, to: mainSha }));
  return { differs, behind: differs.filter((path) => moved.has(path)) };
}

export function resolveSides(opts: {
  git: GitRunner;
  hub: string;
  runtimeRoot: string;
  configFile: string;
  promptFile: string;
  mainSha: string;
  prSha: string;
  scratch: string;
  env: NodeJS.ProcessEnv;
  providerEnv: PhoebeConfig["providerEnv"];
  runChild?: RunSettingsChild;
  log: (line: string) => void;
}): Sides {
  const { git, hub } = opts;
  const runChild = opts.runChild ?? defaultRunSettingsChild;

  const tracked = (sha: string, path: string): boolean => {
    try {
      git(["cat-file", "-e", `${sha}:${path}`], { cwd: hub, stdio: "pipe" });
      return true;
    } catch {
      return false;
    }
  };
  const show = (sha: string, path: string): string =>
    git(["show", `${sha}:${path}`], { cwd: hub, stdio: "pipe" });

  let gitPrefix: string | null = null;
  try {
    gitPrefix = git(["rev-parse", "--show-prefix"], {
      cwd: opts.runtimeRoot,
      stdio: "pipe",
    }).trim();
  } catch {
    gitPrefix = null;
  }
  const prefixes = [...new Set([gitPrefix, ""].filter((p): p is string => p !== null))];

  const repoPathAt = (sha: string, path: string): string | null => {
    for (const prefix of prefixes) {
      const candidate = underPrefix(prefix, path);
      if (candidate !== null && tracked(sha, candidate)) return candidate;
    }
    return null;
  };

  const exportTree = (sha: string, dir: string): void => {
    mkdirSync(dir, { recursive: true });
    const tar = `${dir}.tar`;
    try {
      git(["archive", "--format=tar", "-o", tar, sha], { cwd: hub, stdio: "pipe" });
      execFileSync("tar", ["-xf", tar, "-C", dir], { stdio: "pipe" });
    } finally {
      rmSync(tar, { force: true });
    }
  };

  const readSettings = (sha: string, label: string, configPath: string): TreeSettings => {
    const tree = join(opts.scratch, `tree-${label}`);
    const home = join(opts.scratch, `home-${label}`);
    mkdirSync(home, { recursive: true });
    exportTree(sha, tree);
    try {
      const result = runChild({
        script: READ_SETTINGS_SCRIPT,
        configPath: join(tree, configPath),
        cwd: join(tree, posix.dirname(configPath)),
        env: settingsChildEnv({ parentEnv: opts.env, providerEnv: opts.providerEnv, home }),
      });
      if (result.status !== 0) {
        const tail = result.stderr.trim().split("\n").slice(-5).join("\n");
        throw new Error(
          `could not read the \`issues\` settings from ${configPath} at ${sha.slice(0, 12)}` +
            `${result.status === null ? " (killed)" : ` (exit ${result.status})`}` +
            `${tail === "" ? "." : `:\n${tail}`}`,
        );
      }
      const settings = parseTreeSettings(result.stdout, `${configPath} at ${sha.slice(0, 12)}`);
      const rel = relative(tree, settings.promptFile);
      return {
        ...settings,
        promptFile:
          rel === "" || rel.startsWith("..") || isAbsolute(rel)
            ? settings.promptFile
            : rel.split(sep).join("/"),
      };
    } finally {
      rmSync(tree, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  };

  const configPath =
    repoPathAt(opts.mainSha, opts.configFile) ?? repoPathAt(opts.prSha, opts.configFile);

  const sideAt = (
    sha: string,
    label: string,
  ): { settings: IssuesSettings | null; prompt: Side["prompt"] | null; outside: string | null } => {
    let settings: IssuesSettings | null = null;
    let promptPath: string | null = null;
    let outside: string | null = null;
    if (configPath !== null && tracked(sha, configPath)) {
      const read = readSettings(sha, label, configPath);
      settings = { provider: read.provider, model: read.model, effort: read.effort };
      if (isAbsolute(read.promptFile)) outside = read.promptFile;
      else promptPath = read.promptFile;
    } else {
      promptPath = repoPathAt(sha, opts.promptFile);
    }
    const prompt =
      promptPath !== null && tracked(sha, promptPath)
        ? { text: show(sha, promptPath), path: promptPath, fromTree: true }
        : null;
    return { settings, prompt, outside };
  };

  const main = sideAt(opts.mainSha, "main");
  const mainPrompt: Side["prompt"] = main.prompt ?? {
    text:
      main.outside !== null
        ? readFileSync(main.outside, "utf8")
        : loadPromptTemplate(opts.promptFile, opts.runtimeRoot),
    path: main.outside ?? opts.promptFile,
    fromTree: false,
  };
  const pr = sideAt(opts.prSha, "pr");
  if (pr.prompt === null && pr.outside !== null) {
    opts.log(`the PR's config names a prompt outside its tree (${pr.outside}); main's is used.`);
  }
  return {
    main: { sha: opts.mainSha, settings: main.settings, prompt: mainPrompt },
    pr: {
      sha: opts.prSha,
      settings: pr.settings ?? main.settings,
      prompt: pr.prompt ?? mainPrompt,
    },
    guidance: compareGuidance(opts),
  };
}
