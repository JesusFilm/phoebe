import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  HarnessApplyOutcome,
  HarnessFacts,
  HarnessRemoveOutcome,
  HarnessName,
  HarnessPin,
  HarnessReport,
  HarnessUpdate,
  HarnessUpdateOutcome,
  ToolAddOutcome,
} from "phoebe-agent/contracts";
import { AGENT_PROVIDER_NAMES, perProvider } from "phoebe-agent/contracts/agent-providers";
import {
  defaultCommandRunner,
  resolveDeploymentCompose,
  runCompose,
  type CommandRunner,
} from "../../../src/deployment-compose.ts";
import { providerBlock, removeProviderBlock } from "../../../src/provider-install.ts";
import { readClaudeAuth } from "./claude-auth.ts";
import { PHOEBE_SERVICE } from "./container-read.ts";
import { deploymentDirOf } from "./deployment-dir.ts";

/** Every harness, in the order a page lists them: claude, the default, first. */
export const HARNESS_NAMES: readonly HarnessName[] = AGENT_PROVIDER_NAMES;

/** The command the engine spawns for each. */
export const HARNESS_COMMANDS: Record<HarnessName, string> = perProvider(({ command }) => command);

/** A harness installed from its vendor's own tarball, one per architecture. */
export type TarballInstall = {
  /** The vendor's name for it, as a refusal says it. */
  readonly label: string;
  /** What a line that fetches the pinned tarball contains. */
  readonly downloads: string;
  /** What a line that pipes the vendor's installer, which pins nothing, contains. */
  readonly installer: string;
  readonly shaArgs: { readonly x64: string; readonly arm64: string };
  /** The `ARG` for the build number, for a vendor whose tarball URL has one. */
  readonly buildArg?: string;
  /** The newest published version, or null when the vendor's answer names none. */
  readonly latest: (fetchText: TextFetcher) => Promise<string | null>;
  /** What to pin `version` by. Throws when the vendor serves nothing to pin. */
  readonly pinsFor: (
    version: string,
    ask: { fetchText: TextFetcher; digest: Digester },
  ) => Promise<TarballPins>;
  /** The script that puts it into a running container, then the script's arguments. */
  readonly apply: (version: string, pins: TarballPins) => readonly [string, ...string[]];
};

const CURSOR_SHA_ARGS = { x64: "CURSOR_AGENT_SHA256_X64", arm64: "CURSOR_AGENT_SHA256_ARM64" };
const CURSOR_DOWNLOADS = "downloads.cursor.com";
const CURSOR_INSTALLER = "https://cursor.com/install";

const ANTIGRAVITY_DOWNLOADS = "storage.googleapis.com/antigravity-public/antigravity-cli";
const ANTIGRAVITY_MANIFESTS =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";

const NPM_REGISTRY = "https://registry.npmjs.org";
const GROK_LAUNCHER_PACKAGE = "@xai-official/grok";
const GROK_DOWNLOADS = "registry.npmjs.org/@xai-official/grok-linux-";

const CURSOR_TARBALL: TarballInstall = {
  label: "Cursor agent",
  downloads: CURSOR_DOWNLOADS,
  installer: "cursor.com/install",
  shaArgs: CURSOR_SHA_ARGS,
  latest: latestCursor,
  pinsFor: cursorPins,
  apply: (version, { x64, arm64 }) => [applyCursorScript(), version, x64, arm64],
};

const ANTIGRAVITY_TARBALL: TarballInstall = {
  label: "Antigravity",
  downloads: ANTIGRAVITY_DOWNLOADS,
  installer: "antigravity.google/cli/install",
  shaArgs: { x64: "ANTIGRAVITY_SHA256_X64", arm64: "ANTIGRAVITY_SHA256_ARM64" },
  buildArg: "ANTIGRAVITY_BUILD",
  latest: async (fetchText) => (await antigravityRelease("x64", fetchText)).version,
  pinsFor: antigravityPins,
  apply: (version, { x64, arm64, build = "" }) => [
    applyAntigravityScript(),
    version,
    build,
    x64,
    arm64,
  ],
};

const GROK_TARBALL: TarballInstall = {
  label: "Grok",
  downloads: GROK_DOWNLOADS,
  installer: "x.ai/cli/install",
  shaArgs: { x64: "GROK_SHA256_X64", arm64: "GROK_SHA256_ARM64" },
  latest: (fetchText) => latestOnNpm(GROK_LAUNCHER_PACKAGE, fetchText),
  pinsFor: grokPins,
  apply: (version, { x64, arm64 }) => [applyGrokScript(), version, x64, arm64],
};

type HarnessInstall =
  | { readonly package: string; readonly arg: string }
  | { readonly package: null; readonly arg: string; readonly tarball: TarballInstall };

/** How each is installed, from npm or a vendor's tarball, and the `ARG` that pins it. */
export const HARNESSES: Record<HarnessName, HarnessInstall> = {
  claude: { package: "@anthropic-ai/claude-code", arg: "CLAUDE_CODE_VERSION" },
  cursor: { package: null, arg: "CURSOR_AGENT_VERSION", tarball: CURSOR_TARBALL },
  codex: { package: "@openai/codex", arg: "CODEX_VERSION" },
  pi: { package: "@earendil-works/pi-coding-agent", arg: "PI_CODING_AGENT_VERSION" },
  opencode: { package: "opencode-ai", arg: "OPENCODE_VERSION" },
  antigravity: { package: null, arg: "ANTIGRAVITY_VERSION", tarball: ANTIGRAVITY_TARBALL },
  grok: { package: null, arg: "GROK_VERSION", tarball: GROK_TARBALL },
};

/** What a tarball harness is pinned by besides its version. */
export type TarballPins = {
  readonly x64: string;
  readonly arm64: string;
  /** The build number, for a vendor whose tarball URL has one. */
  readonly build?: string;
};

/** The engine's own package: what the image installs to boot from. */
export const LAUNCHER_PACKAGE = "phoebe-agent";

const SAFE_VERSION = /^[0-9][0-9A-Za-z.-]{0,63}$/;
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;

const isComment = (line: string): boolean => /^\s*#/.test(line);

function argsOf(lines: readonly string[]): Map<string, string> {
  const args = new Map<string, string>();
  for (const line of lines) {
    if (isComment(line)) continue;
    const match = /^ARG[ \t]+([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trimEnd());
    if (match !== null) args.set(match[1]!, match[2]!.replace(/^(['"])(.*)\1$/, "$2"));
  }
  return args;
}

function packageSpec(pkg: string): RegExp {
  const escaped = pkg.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const insideAnOptionValue = `--[\\w-]+=(?:"[^"]*|'[^']*|[^\\s"']*)`;
  return new RegExp(
    `(?<!${insideAnOptionValue})(?<![\\w/.=-])${escaped}(?:@([^\\s"'\\\\;&|]+))?(?=[\\s"'\\\\;&|]|$)`,
    "g",
  );
}

function variableOf(spec: string): string | null {
  const match = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(spec);
  return match === null ? null : match[1]!;
}

/** What a Dockerfile says about every harness. Comments are not instructions. */
export function readHarnessPins(content: string): Record<HarnessName, HarnessPin> {
  const lines = content.split(/\r?\n/);
  const live = lines.filter((line) => !isComment(line));
  const args = argsOf(lines);
  const pins = {} as Record<HarnessName, HarnessPin>;

  for (const harness of HARNESS_NAMES) {
    const install = HARNESSES[harness];
    pins[harness] =
      install.package === null
        ? tarballPin(live, args.get(install.arg), install.tarball)
        : packagePin(live, args, install.package);
  }
  return pins;
}

function tarballPin(
  live: readonly string[],
  version: string | undefined,
  { downloads, installer }: TarballInstall,
): HarnessPin {
  if (version !== undefined && live.some((line) => line.includes(downloads))) {
    return { kind: "pinned", version };
  }
  return live.some((line) => line.includes(installer)) ? { kind: "unpinned" } : { kind: "absent" };
}

function packagePin(
  live: readonly string[],
  args: ReadonlyMap<string, string>,
  pkg: string,
): HarnessPin {
  for (const line of live) {
    const match = packageSpec(pkg).exec(line);
    if (match === null) continue;
    const spec = match[1];
    const variable = spec === undefined ? null : variableOf(spec);
    const version = variable === null ? spec : args.get(variable);
    return version !== undefined && EXACT_VERSION.test(version)
      ? { kind: "pinned", version }
      : { kind: "unpinned" };
  }
  return { kind: "absent" };
}

/**
 * What a Dockerfile says about the launcher. Absent is a real answer here: a
 * container that runs the engine from a mounted checkout installs none.
 */
export function readLauncherPin(content: string): HarnessPin {
  const lines = content.split(/\r?\n/);
  return packagePin(
    lines.filter((line) => !isComment(line)),
    argsOf(lines),
    LAUNCHER_PACKAGE,
  );
}

function needsTarballPins(content: string, { shaArgs, buildArg }: TarballInstall): boolean {
  const args = argsOf(content.split(/\r?\n/));
  return buildArg !== undefined || args.has(shaArgs.x64) || args.has(shaArgs.arm64);
}

/** Whether moving Cursor's pin in this Dockerfile needs the two digests. */
export function needsCursorDigests(content: string): boolean {
  return needsTarballPins(content, CURSOR_TARBALL);
}

export type PinRewrite =
  | { ok: true; content: string; from: string | null }
  | { ok: false; why: string; instruction: string | null };

function setArg(lines: string[], name: string, value: string): boolean {
  let moved = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (isComment(line)) continue;
    if (new RegExp(`^ARG[ \\t]+${name}=`).test(line)) {
      lines[index] = `ARG ${name}=${value}`;
      moved = true;
    }
  }
  return moved;
}

function setTarballPins(
  lines: string[],
  { shaArgs, buildArg }: TarballInstall,
  pins: TarballPins,
): boolean {
  return [
    setArg(lines, shaArgs.x64, pins.x64),
    setArg(lines, shaArgs.arm64, pins.arm64),
    buildArg === undefined || (pins.build !== undefined && setArg(lines, buildArg, pins.build)),
  ].every(Boolean);
}

function insertionPoint(lines: readonly string[]): { index: number; after: boolean } | null {
  let last = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (!isComment(lines[index]!) && /\bnpm\s+(install|i)\s+(-g|--global)\b/.test(lines[index]!)) {
      last = index;
    }
  }
  if (last !== -1) {
    while (last < lines.length - 1 && /\\\s*$/.test(lines[last]!)) last += 1;
    let open: string | null = null;
    for (let index = 0; index <= last; index += 1) {
      const marker = /^# phoebe:(provider|end-provider) (\S+)\s*$/.exec(lines[index]!);
      if (marker === null) continue;
      open = marker[1] === "provider" ? marker[2]! : null;
    }
    if (open !== null) {
      const close = lines.findIndex(
        (line, index) => index > last && line.trimEnd() === `# phoebe:end-provider ${open}`,
      );
      if (close !== -1) last = close;
    }
    return { index: last + 1, after: true };
  }
  const user = lines.findIndex(
    (line) => /^USER[ \t]+/.test(line) && !/^USER[ \t]+(root|0)\b/.test(line),
  );
  if (user === -1) return null;
  let at = user;
  while (at > 0 && isComment(lines[at - 1]!)) at -= 1;
  return { index: at, after: false };
}

/**
 * The Dockerfile with one harness pinned to `version`.
 *
 * An npm harness is rewritten where it is installed: the ARG its spec names, or
 * the spec itself, and a bare package name gains one. A tarball harness's
 * version, digests and build number move together. One the Dockerfile does not
 * install at all is added as its block from `template`, the shipped
 * templates/container/Dockerfile, pinned to `version` and put beside the global
 * installs already there ({@link insertionPoint}).
 */
export function rewriteHarnessPin(
  content: string,
  harness: HarnessName,
  version: string,
  pins?: TarballPins,
  template?: string,
): PinRewrite {
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const before = readHarnessPins(content)[harness];
  const from = before.kind === "pinned" ? before.version : null;
  const install = HARNESSES[harness];
  const { arg } = install;

  if (before.kind === "absent") {
    if (install.package === null && pins === undefined) {
      return { ok: false, why: "the tarball digests were not computed", instruction: null };
    }
    const scaffold = `Copy the ${harness} block from a container/Dockerfile scaffolded with \`phoebe init --providers ${harness}\``;
    const block = template === undefined ? null : providerBlock(template, harness);
    if (block === null) {
      return {
        ok: false,
        why: "the shipped Dockerfile template could not be read for its block",
        instruction: `${scaffold}, and set ${arg}=${version}.`,
      };
    }
    const pinned =
      setArg(block, arg, version) &&
      (install.package !== null ||
        (pins !== undefined && setTarballPins(block, install.tarball, pins)));
    if (!pinned) {
      return {
        ok: false,
        why: `the template's ${harness} block declares no ${arg} to pin`,
        instruction: `${scaffold}, and set ${arg}=${version}.`,
      };
    }
    const at = insertionPoint(lines);
    if (at === null) {
      return {
        ok: false,
        why: "this Dockerfile has no global npm install or USER line to put the install beside",
        instruction: `${scaffold} to where the image still runs as root, and set ${arg}=${version}.`,
      };
    }
    lines.splice(at.index, 0, ...(at.after ? ["", ...block] : [...block, ""]));
    return { ok: true, content: lines.join(newline), from };
  }

  if (install.package === null) {
    const { tarball } = install;
    const instruction = `Copy the ${tarball.label} block from a freshly scaffolded container/Dockerfile, then pin it here.`;
    if (!setArg(lines, arg, version)) {
      return { ok: false, why: `this Dockerfile has no ${arg} to move`, instruction };
    }
    if (needsTarballPins(content, tarball)) {
      if (pins === undefined) {
        return { ok: false, why: "the tarball digests were not computed", instruction: null };
      }
      if (!setTarballPins(lines, tarball, pins) && tarball.buildArg !== undefined) {
        return {
          ok: false,
          why: `this Dockerfile lacks ${tarball.buildArg} or a digest ARG to move with ${arg}`,
          instruction,
        };
      }
    }
    return { ok: true, content: lines.join(newline), from };
  }

  let variable: string | null = null;
  for (const line of lines) {
    if (isComment(line)) continue;
    const match = packageSpec(install.package).exec(line);
    if (match === null) continue;
    variable = match[1] === undefined ? null : variableOf(match[1]);
    break;
  }
  if (variable !== null && setArg(lines, variable, version)) {
    return { ok: true, content: lines.join(newline), from };
  }
  for (let index = 0; index < lines.length; index += 1) {
    if (isComment(lines[index]!)) continue;
    lines[index] = lines[index]!.replace(
      packageSpec(install.package),
      `${install.package}@${version}`,
    );
  }
  return { ok: true, content: lines.join(newline), from };
}

const continues = (line: string): boolean => /\\\s*$/.test(line);

function instructionEnd(lines: readonly string[], start: number): number {
  let end = start;
  while (end < lines.length - 1 && continues(lines[end]!)) end += 1;
  return end;
}

export type Removal = { ok: true; content: string } | { ok: false; why: string };

/**
 * The Dockerfile without one harness.
 *
 * A block between `# phoebe:provider` markers, as `phoebe init` and an add
 * here write it, goes whole. A Dockerfile from before the markers is read line
 * by line: an npm harness comes off the line that installs it. A line left installing
 * nothing goes, and so does the ARG only it used and the comment this file
 * wrote above it. A tarball harness goes whole: its ARGs and the RUN that fetches
 * the tarball, through its continuations. The scaffold's own comments stay;
 * they describe the choice, not the line, and nothing here is the author of them.
 */
export function removeHarness(content: string, harness: HarnessName): Removal {
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const before = readHarnessPins(content)[harness];
  if (before.kind === "absent") return { ok: false, why: "the Dockerfile does not install it" };
  const marked = removeProviderBlock(content, harness);
  if (marked !== null) return { ok: true, content: marked };
  const install = HARNESSES[harness];
  const gone = new Set<number>();
  const drop = (index: number): void => {
    gone.add(index);
    let top = index;
    while (top > 0 && isComment(lines[top - 1]!)) top -= 1;
    if (top < index && /^# (The CLI the "|Cursor's agent CLI)/.test(lines[top]!)) {
      for (let at = top; at < index; at += 1) gone.add(at);
    }
  };

  if (install.package === null) {
    const { downloads, installer, shaArgs, buildArg } = install.tarball;
    const own = [
      install.arg,
      shaArgs.x64,
      shaArgs.arm64,
      ...(buildArg === undefined ? [] : [buildArg]),
    ];
    const ownArg = new RegExp(`^ARG[ \\t]+(${own.join("|")})=`);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (isComment(line) || gone.has(index)) continue;
      if (ownArg.test(line)) {
        drop(index);
        continue;
      }
      if (/^RUN\b/.test(line)) {
        const end = instructionEnd(lines, index);
        const whole = lines.slice(index, end + 1).join("\n");
        if (whole.includes(downloads) || whole.includes(installer)) {
          drop(index);
          for (let more = index + 1; more <= end; more += 1) gone.add(more);
          index = end;
        }
      }
    }
    const archUsed = lines.some(
      (line, index) =>
        !gone.has(index) && !isComment(line) && !/^ARG\b/.test(line) && line.includes("TARGETARCH"),
    );
    if (!archUsed) {
      lines.forEach((line, index) => {
        if (!isComment(line) && /^ARG[ \t]+TARGETARCH\s*$/.test(line)) gone.add(index);
      });
    }
  } else {
    let variable: string | null = null;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (isComment(line)) continue;
      const match = packageSpec(install.package).exec(line);
      if (match === null) continue;
      if (match[1] !== undefined) variable = variableOf(match[1]) ?? variable;
      const without = line
        .replace(packageSpec(install.package), "")
        .replace(/[ \t]*(""|'')/g, "")
        .replace(/[ \t]{2,}/g, " ")
        .trimEnd();
      if (
        /^RUN\s+(sudo\s+)?npm\s+(install|i)\s+(-g|--global)(\s+-[-\w]+(=("[^"]*"|'[^']*'|[^\s"']*))?)*\s*\\?$/.test(
          without,
        )
      ) {
        const end = instructionEnd(lines, index);
        const continued = lines
          .slice(index + 1, end + 1)
          .some((rest) => rest.trim() !== "" && rest.trim() !== "\\");
        if (!continued) {
          drop(index);
          for (let more = index + 1; more <= end; more += 1) gone.add(more);
          index = end;
          continue;
        }
      }
      lines[index] = without;
    }
    if (variable !== null) {
      const stillUsed = lines.some(
        (line, index) =>
          !gone.has(index) &&
          !isComment(line) &&
          !/^ARG\b/.test(line) &&
          line.includes(`\${${variable}}`),
      );
      if (!stillUsed) {
        lines.forEach((line, index) => {
          if (!isComment(line) && new RegExp(`^ARG[ \\t]+${variable}=`).test(line)) drop(index);
        });
      }
    }
  }

  const kept = lines.filter((_, index) => !gone.has(index));
  const tidy = kept.filter(
    (line, index) => !(line.trim() === "" && index > 0 && kept[index - 1]!.trim() === ""),
  );
  return { ok: true, content: tidy.join(newline) };
}

function numbersOf(version: string): [number, number, number] | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(version);
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Is `current` older than `latest`? Null when either cannot be read. */
export function isBehind(current: string | null, latest: string | null): boolean | null {
  if (current === null || latest === null) return null;
  if (current === latest) return false;
  const a = numbersOf(current);
  const b = numbersOf(latest);
  if (a === null || b === null) return null;
  for (let index = 0; index < 3; index += 1) {
    if (a[index]! !== b[index]!) return a[index]! < b[index]!;
  }
  return true;
}

const UNWRITABLE_SCRIPT =
  'for d in /data/*; do if [ -d "$d" ] && [ ! -w "$d" ]; then printf "unwritable|%s\\n" "$d"; fi; done';

/**
 * The tools a config's commands may start with, each with how a Dockerfile
 * installs it and how to tell that it does. Node's own `npm` and `npx` are in
 * every image and are not listed. The engine runs the four commands with `sh`,
 * so the first word is what has to be on the PATH.
 */
export const TOOLS: Record<string, { label: string; lines: string[]; installed: RegExp }> = {
  vp: {
    label: "vite-plus",
    lines: [
      "# vite-plus, which the tenant's commands run as `vp`.",
      "RUN npm install -g vite-plus",
    ],
    installed: /vite-plus/,
  },
  pnpm: {
    label: "pnpm",
    lines: [
      "# pnpm, through corepack, which ships with Node and fetches the version each repo pins.",
      "RUN corepack enable",
    ],
    installed: /corepack enable|install -g pnpm|pnpm@/,
  },
  yarn: {
    label: "yarn",
    lines: ["# yarn, through corepack, which ships with Node.", "RUN corepack enable"],
    installed: /corepack enable|install -g yarn/,
  },
  bun: {
    label: "bun",
    lines: ["# bun, which the tenant's commands run.", "RUN npm install -g bun"],
    installed: /install -g bun|oven\/bun/,
  },
};

const TOOLS_SCRIPT = `for t in ${Object.keys(TOOLS).join(" ")}; do if command -v "$t" >/dev/null 2>&1; then printf "tool|%s\\n" "$t"; fi; done`;

/** The same questions asked of a one-off container, for an install that is not running. */
export const UNWRITABLE_ARGV: readonly string[] = [
  "run",
  "--rm",
  "-T",
  "--no-deps",
  "--entrypoint",
  "sh",
  PHOEBE_SERVICE,
  "-c",
  `${UNWRITABLE_SCRIPT}; ${TOOLS_SCRIPT}`,
];

/** The tools on the container's PATH, off the probe's output. */
export function parseTools(stdout: string): string[] {
  const tools: string[] = [];
  for (const line of stdout.split("\n")) {
    const [name, said] = line.trim().split("|");
    if (name === "tool" && said !== undefined && said in TOOLS) tools.push(said);
  }
  return tools;
}

/** The tools a Dockerfile installs, by reading its live lines. */
export function readDockerfileTools(content: string): string[] {
  const live = content.split(/\r?\n/).filter((line) => !isComment(line));
  return Object.entries(TOOLS)
    .filter(([, tool]) => live.some((line) => tool.installed.test(line)))
    .map(([name]) => name);
}

/**
 * The Dockerfile with one tool's install written in, beside the global installs
 * already there ({@link insertionPoint}). One the file already installs is
 * left as it is.
 */
export function addToolLines(content: string, tool: string): Removal {
  const known = TOOLS[tool];
  if (known === undefined)
    return { ok: false, why: `${tool} is not a tool this knows how to install` };
  if (readDockerfileTools(content).includes(tool)) {
    return { ok: false, why: `the Dockerfile already installs ${known.label}` };
  }
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const at = insertionPoint(lines);
  if (at === null) {
    return {
      ok: false,
      why: "this Dockerfile has no global npm install or USER line to put it beside",
    };
  }
  lines.splice(at.index, 0, ...(at.after ? ["", ...known.lines] : [...known.lines, ""]));
  return { ok: true, content: lines.join(newline) };
}

/**
 * Give everything under `/data` to the user in `$1`, as root, in a one-off
 * container with the install's own volumes mounted. What the docs give as the
 * one-time step after the move to an unprivileged image (docs/upgrading.md).
 */
export function chownArgv(user: string): readonly string[] {
  return [
    "run",
    "--rm",
    "-T",
    "--no-deps",
    "--user",
    "root",
    "--entrypoint",
    "sh",
    PHOEBE_SERVICE,
    "-c",
    'u="$1"; g=$(id -g "$u" 2>/dev/null || echo "$u"); chown -R "$u:$g" /data && echo done',
    "sh",
    user,
  ];
}

const VERSIONS_SCRIPT =
  `for c in ${Object.values(HARNESS_COMMANDS).join(" ")}; do if command -v "$c" >/dev/null 2>&1; then ` +
  'printf "%s|%s\\n" "$c" "$(timeout 20 "$c" --version 2>/dev/null | head -n 1)"; ' +
  'else printf "%s|\\n" "$c"; fi; done; ' +
  `printf "${LAUNCHER_PACKAGE}|%s\\n" "$(sed -n 's/.*"version": *"\\([^"]*\\)".*/\\1/p' ` +
  `"$(npm root -g 2>/dev/null)/${LAUNCHER_PACKAGE}/package.json" 2>/dev/null | head -n 1)"; ` +
  `printf "uid|%s\\n" "$(id -u)"; ${UNWRITABLE_SCRIPT}; ${TOOLS_SCRIPT}`;

export const VERSIONS_ARGV: readonly string[] = [
  "exec",
  "-T",
  PHOEBE_SERVICE,
  "sh",
  "-c",
  VERSIONS_SCRIPT,
];

/** What the script printed, by harness. A line with no version in it is null. */
export function parseVersions(stdout: string): Record<HarnessName, string | null> {
  const versions: Record<HarnessName, string | null> = perProvider(() => null);
  for (const line of stdout.split("\n")) {
    const [command, said] = line.trim().split("|");
    const harness = HARNESS_NAMES.find((name) => HARNESS_COMMANDS[name] === command);
    if (harness === undefined || said === undefined) continue;
    versions[harness] = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?/.exec(said)?.[0] ?? null;
  }
  return versions;
}

/** The uid the container runs as, off the same output, or null when it did not say. */
export function parseUid(stdout: string): number | null {
  for (const line of stdout.split("\n")) {
    const [name, said] = line.trim().split("|");
    if (name === "uid" && said !== undefined && /^\d+$/.test(said)) return Number(said);
  }
  return null;
}

/** The mount points the probe could not write, off its output. */
export function parseUnwritable(stdout: string): string[] {
  const paths: string[] = [];
  for (const line of stdout.split("\n")) {
    const [name, said] = line.trim().split("|");
    if (name === "unwritable" && said !== undefined && said.startsWith("/")) paths.push(said);
  }
  return paths;
}

/** The user a Dockerfile's last live `USER` names, without its group; null when it has none. */
export function dockerfileUser(content: string): string | null {
  let last: string | null = null;
  for (const line of content.split(/\r?\n/)) {
    if (isComment(line)) continue;
    const match = /^USER[ \t]+(\S+)/.exec(line);
    if (match !== null) last = match[1]!.split(":")[0] ?? null;
  }
  return last;
}

/** Whether a `USER` value, a Dockerfile's or an image's, is root. No user at all is root. */
export function isRootUser(user: string): boolean {
  const name = user.trim().split(":")[0] ?? "";
  return name === "" || name === "root" || name === "0";
}

/**
 * Whether a Dockerfile ends on a non-root `USER`. The last live one decides,
 * as it does for the image: a `USER root` for an install step followed by a
 * drop is a drop, and a Dockerfile with none runs as root.
 */
export function dockerfileDropsPrivileges(content: string): boolean {
  const user = dockerfileUser(content);
  return user !== null && !isRootUser(user);
}

/** The launcher's version off the same output, or null when the container installs none. */
export function parseLauncherVersion(stdout: string): string | null {
  for (const line of stdout.split("\n")) {
    const [name, said] = line.trim().split("|");
    if (name === LAUNCHER_PACKAGE && said !== undefined) {
      return /\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?/.exec(said)?.[0] ?? null;
    }
  }
  return null;
}

const LOG_TAIL_FOR_AUTH = 400;

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Where an apply script puts a harness and the commands that start it. */
export interface ApplyPaths {
  /** The directory on PATH that holds the harness command, `/usr/local/bin` in the image. */
  binDir: string;
  /** The directory each version is installed under. */
  installRoot: string;
}

/** The paths the shipped image uses for the npm-installed harnesses. */
export const NPM_APPLY_PATHS: ApplyPaths = {
  binDir: "/usr/local/bin",
  installRoot: "/opt/phoebe-harness",
};

/** The paths the shipped image uses for the harnesses installed from a tarball. */
export const TARBALL_APPLY_PATHS: ApplyPaths = { binDir: "/usr/local/bin", installRoot: "/opt" };

function refuseWrapped(names: string): readonly string[] {
  return [
    `for n in ${names}; do`,
    '  if [ -e "$b/$n" ] && [ ! -L "$b/$n" ]; then',
    '    echo "$b/$n is a file, not a symlink: the image wraps $n, so change its version in the image" >&2',
    "    exit 1",
    "  fi",
    "done",
  ];
}

/**
 * The script that installs `$3` of npm package `$2`, its install script
 * allowed, and points `$1` at it once the new command answers `--version`.
 * It refuses, before installing anything, when the command is a file the image
 * put there rather than a symlink.
 */
export function applyNpmScript(paths: ApplyPaths = NPM_APPLY_PATHS): string {
  return [
    "set -eu",
    'h="$1"; pkg="$2"; v="$3"',
    `b=${shellQuote(paths.binDir)}; r=${shellQuote(paths.installRoot)}`,
    ...refuseWrapped('"$h"'),
    'd="$r/$h-$v"',
    'if ! "$d/bin/$h" --version >/dev/null 2>&1; then',
    '  rm -rf "$d.tmp" "$d"',
    '  npm install -g --prefix "$d.tmp" "$pkg@$v" --allow-scripts="$pkg" >/tmp/phoebe-harness.log 2>&1 ' +
      "|| { tail -n 3 /tmp/phoebe-harness.log >&2; exit 1; }",
    '  "$d.tmp/bin/$h" --version >/dev/null 2>&1 ' +
      '|| { rm -rf "$d.tmp"; echo "$pkg@$v installed, but $h does not run" >&2; exit 1; }',
    '  mkdir -p "$r"; mv "$d.tmp" "$d"',
    "fi",
    'ln -sfn "$d/bin/$h" "$b/$h.new"',
    'mv -Tf "$b/$h.new" "$b/$h"',
    '"$b/$h" --version 2>/dev/null | head -n 1',
  ].join("\n");
}

/**
 * The script that installs Cursor `$1`, checked against `$2` (x64) or `$3`
 * (arm64), and points `agent` and `cursor-agent` at it. It refuses, before
 * downloading anything, when either command is a file the image put there.
 */
export function applyCursorScript(paths: ApplyPaths = TARBALL_APPLY_PATHS): string {
  return [
    "set -eu",
    'v="$1"',
    `b=${shellQuote(paths.binDir)}; r=${shellQuote(paths.installRoot)}`,
    ...refuseWrapped("agent cursor-agent"),
    'case "$(dpkg --print-architecture 2>/dev/null || uname -m)" in',
    '  amd64|x86_64) a=x64; s="$2" ;;',
    '  arm64|aarch64) a=arm64; s="$3" ;;',
    '  *) echo "cursor-agent publishes no build for this architecture" >&2; exit 1 ;;',
    "esac",
    'd="$r/cursor-agent-$v"',
    'if [ ! -x "$d/cursor-agent" ]; then',
    "  t=$(mktemp)",
    `  curl -fsSL -o "$t" "https://${CURSOR_DOWNLOADS}/lab/$v/linux/$a/agent-cli-package.tar.gz"`,
    '  if [ -n "$s" ]; then echo "$s  $t" | sha256sum -c - >/dev/null; fi',
    '  rm -rf "$d.tmp"; mkdir -p "$d.tmp"',
    '  tar --strip-components=1 -xzf "$t" -C "$d.tmp"',
    '  chmod 0711 "$d.tmp/node"; rm -f "$t"; mv "$d.tmp" "$d"',
    "fi",
    "for n in agent cursor-agent; do",
    '  ln -sfn "$d/cursor-agent" "$b/$n.new"',
    '  mv -Tf "$b/$n.new" "$b/$n"',
    "done",
    '"$b/agent" --version 2>/dev/null | head -n 1',
  ].join("\n");
}

/**
 * The script that installs build `$2` of Antigravity `$1`, checked against `$3`
 * (x64) or `$4` (arm64), and points `agy` at it. It refuses, before downloading
 * anything, when `agy` is a file the image put there or no digest is pinned.
 */
export function applyAntigravityScript(paths: ApplyPaths = TARBALL_APPLY_PATHS): string {
  return [
    "set -eu",
    'v="$1"; build="$2"',
    `b=${shellQuote(paths.binDir)}; r=${shellQuote(paths.installRoot)}`,
    ...refuseWrapped("agy"),
    'case "$(dpkg --print-architecture 2>/dev/null || uname -m)" in',
    '  amd64|x86_64) p=linux-x64/cli_linux_x64; s="$3" ;;',
    '  arm64|aarch64) p=linux-arm/cli_linux_arm64; s="$4" ;;',
    '  *) echo "Antigravity publishes no build for this architecture" >&2; exit 1 ;;',
    "esac",
    'if [ -z "$build" ] || [ -z "$s" ]; then',
    '  echo "the Dockerfile pins no build number or digest for Antigravity" >&2; exit 1',
    "fi",
    'd="$r/antigravity-cli-$v-$build"',
    'if [ ! -x "$d/antigravity" ]; then',
    "  t=$(mktemp)",
    `  curl -fsSL -o "$t" "https://${ANTIGRAVITY_DOWNLOADS}/$v-$build/$p.tar.gz"`,
    '  echo "$s  $t" | sha256sum -c - >/dev/null',
    '  rm -rf "$d.tmp"; mkdir -p "$d.tmp"',
    '  tar -xzf "$t" -C "$d.tmp"',
    '  chmod 0711 "$d.tmp/antigravity"; rm -f "$t"; mv "$d.tmp" "$d"',
    "fi",
    'ln -sfn "$d/antigravity" "$b/agy.new"',
    'mv -Tf "$b/agy.new" "$b/agy"',
    '"$b/agy" --version 2>/dev/null | head -n 1',
  ].join("\n");
}

const UNPACK_BROTLI =
  'const fs = require("node:fs"); fs.writeFileSync(process.argv[2], require("node:zlib").brotliDecompressSync(fs.readFileSync(process.argv[1])))';

/**
 * The script that installs Grok `$1`, checked against `$2` (x64) or `$3`
 * (arm64), and points `grok` at it. The container's own node unpacks the binary,
 * which the package holds Brotli-compressed. It refuses, before downloading
 * anything, when `grok` is a file the image put there or no digest is pinned.
 */
export function applyGrokScript(paths: ApplyPaths = TARBALL_APPLY_PATHS): string {
  return [
    "set -eu",
    'v="$1"',
    `b=${shellQuote(paths.binDir)}; r=${shellQuote(paths.installRoot)}`,
    ...refuseWrapped("grok"),
    'case "$(dpkg --print-architecture 2>/dev/null || uname -m)" in',
    '  amd64|x86_64) a=x64; s="$2" ;;',
    '  arm64|aarch64) a=arm64; s="$3" ;;',
    '  *) echo "Grok publishes no build for this architecture" >&2; exit 1 ;;',
    "esac",
    'if [ -z "$s" ]; then echo "the Dockerfile pins no digest for Grok" >&2; exit 1; fi',
    'd="$r/grok-cli-$v"',
    'if ! "$d/grok" --version >/dev/null 2>&1; then',
    "  t=$(mktemp)",
    `  curl -fsSL -o "$t" "https://${GROK_DOWNLOADS}$a/-/grok-linux-$a-$v.tgz"`,
    '  echo "$s  $t" | sha256sum -c - >/dev/null',
    '  rm -rf "$d.tmp"; mkdir -p "$d.tmp"',
    '  tar --strip-components=2 -xzf "$t" -C "$d.tmp" package/bin/grok.br',
    `  node -e ${shellQuote(UNPACK_BROTLI)} "$d.tmp/grok.br" "$d.tmp/grok"`,
    '  chmod 0711 "$d.tmp/grok"; rm -f "$t" "$d.tmp/grok.br"',
    '  "$d.tmp/grok" --version >/dev/null',
    '  rm -rf "$d"; mv "$d.tmp" "$d"',
    "fi",
    'ln -sfn "$d/grok" "$b/grok.new"',
    'mv -Tf "$b/grok.new" "$b/grok"',
    '"$b/grok" --version 2>/dev/null | head -n 1',
  ].join("\n");
}

/**
 * The exec that puts `version` of one harness into the running container. As
 * root, because `/usr/local/bin` and `/opt` are root's in the image; the engine
 * child that runs the result is still the unprivileged user.
 */
export function applyArgv(
  harness: HarnessName,
  version: string,
  pins: TarballPins = { x64: "", arm64: "" },
): readonly string[] {
  const install = HARNESSES[harness];
  const exec = ["exec", "-T", "-u", "root", PHOEBE_SERVICE, "sh", "-c"];
  if (install.package !== null) {
    return [...exec, applyNpmScript(), "sh", HARNESS_COMMANDS[harness], install.package, version];
  }
  const [script, ...args] = install.tarball.apply(version, pins);
  return [...exec, script, "sh", ...args];
}

function tarballPinsOf(content: string, { shaArgs, buildArg }: TarballInstall): TarballPins {
  const args = argsOf(content.split(/\r?\n/));
  return {
    x64: args.get(shaArgs.x64) ?? "",
    arm64: args.get(shaArgs.arm64) ?? "",
    ...(buildArg === undefined ? {} : { build: args.get(buildArg) ?? "" }),
  };
}

/** The two digests a Dockerfile pins for Cursor, empty where it pins none. */
export function cursorDigestsOf(content: string): TarballPins {
  return tarballPinsOf(content, CURSOR_TARBALL);
}

/** GET a URL as text. Throws on anything but a 2xx. */
export type TextFetcher = (url: string) => Promise<string>;
/**
 * The sha256 of what a URL serves, as hex. Throws when `sha512` is given and
 * what arrived does not match it.
 */
export type Digester = (url: string, sha512?: string) => Promise<string>;

export const defaultFetchText: TextFetcher = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.text();
};

export const defaultDigest: Digester = async (url, sha512) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok || response.body === null) throw new Error(`${url} answered ${response.status}`);
  const hash = createHash("sha256");
  const vendorHash = createHash("sha512");
  for await (const chunk of response.body) {
    hash.update(chunk);
    if (sha512 !== undefined) vendorHash.update(chunk);
  }
  if (sha512 !== undefined && vendorHash.digest("hex") !== sha512) {
    throw new Error(`${url} does not match the SHA-512 its vendor publishes`);
  }
  return hash.digest("hex");
};

type AntigravityRelease = {
  readonly version: string;
  readonly build: string;
  readonly url: string;
  readonly sha512: string;
};

async function antigravityRelease(
  arch: "x64" | "arm64",
  fetchText: TextFetcher,
): Promise<AntigravityRelease> {
  const manifest = `${ANTIGRAVITY_MANIFESTS}/linux_${arch === "x64" ? "amd64" : "arm64"}.json`;
  const body = JSON.parse(await fetchText(manifest)) as Record<string, unknown>;
  const { version, url, sha512 } = body;
  if (
    typeof version === "string" &&
    EXACT_VERSION.test(version) &&
    typeof url === "string" &&
    typeof sha512 === "string" &&
    /^[0-9a-f]{128}$/.test(sha512)
  ) {
    const build = /\/[^/]+-(\d+)\/linux-[^/]+\/[^/]+$/.exec(url)?.[1];
    if (build !== undefined && url === antigravityTarball(version, build, arch)) {
      return { version, build, url, sha512 };
    }
  }
  throw new Error(`${manifest} names no tarball the Dockerfile can pin`);
}

async function antigravityPins(
  version: string,
  { fetchText, digest }: { fetchText: TextFetcher; digest: Digester },
): Promise<TarballPins> {
  const [x64, arm64] = await Promise.all([
    antigravityRelease("x64", fetchText),
    antigravityRelease("arm64", fetchText),
  ]);
  for (const release of [x64, arm64]) {
    if (release.version !== version) {
      throw new Error(
        `Antigravity publishes a checksum for its newest version only, which is ${release.version}`,
      );
    }
  }
  if (x64.build !== arm64.build) {
    throw new Error("Antigravity's two architectures are on different builds");
  }
  const [x64Digest, arm64Digest] = await Promise.all([
    digest(x64.url, x64.sha512),
    digest(arm64.url, arm64.sha512),
  ]);
  return { x64: x64Digest, arm64: arm64Digest, build: x64.build };
}

async function grokDigest(
  version: string,
  arch: "x64" | "arm64",
  { fetchText, digest }: { fetchText: TextFetcher; digest: Digester },
): Promise<string> {
  const manifest = `${NPM_REGISTRY}/@xai-official/grok-linux-${arch}/${version}`;
  const { dist } = JSON.parse(await fetchText(manifest)) as { dist?: { integrity?: unknown } };
  const integrity = dist?.integrity;
  const sha512 =
    typeof integrity === "string" ? /^sha512-([A-Za-z0-9+/]{86}==)$/.exec(integrity)?.[1] : null;
  if (!sha512) throw new Error(`${manifest} publishes no SHA-512 to check the tarball against`);
  return digest(grokTarball(version, arch), Buffer.from(sha512, "base64").toString("hex"));
}

async function grokPins(
  version: string,
  ask: { fetchText: TextFetcher; digest: Digester },
): Promise<TarballPins> {
  const [x64, arm64] = await Promise.all([
    grokDigest(version, "x64", ask),
    grokDigest(version, "arm64", ask),
  ]);
  return { x64, arm64 };
}

async function latestOnNpm(pkg: string, fetchText: TextFetcher): Promise<string | null> {
  const body = JSON.parse(await fetchText(`${NPM_REGISTRY}/${pkg}/latest`)) as {
    version?: unknown;
  };
  return typeof body.version === "string" && SAFE_VERSION.test(body.version) ? body.version : null;
}

/** The newest published version of one harness, or null when it cannot be had. */
export async function latestVersion(
  harness: HarnessName,
  fetchText: TextFetcher = defaultFetchText,
): Promise<string | null> {
  const install = HARNESSES[harness];
  try {
    return install.package === null
      ? await install.tarball.latest(fetchText)
      : await latestOnNpm(install.package, fetchText);
  } catch {
    return null;
  }
}

/** The newest published launcher, or null when the registry cannot be had. */
export async function latestLauncherVersion(
  fetchText: TextFetcher = defaultFetchText,
): Promise<string | null> {
  try {
    return await latestOnNpm(LAUNCHER_PACKAGE, fetchText);
  } catch {
    return null;
  }
}

/** Runs `npm` and returns what it printed: the seam `upgrade` asks the registry through. */
export type NpmLike = (args: readonly string[], opts?: { timeout?: number }) => string;

/**
 * An `npm` for `upgrade` that answers the one question it asks of the registry
 * (`npm view <launcher> version`) with a version already looked up, and hands
 * everything else to the real one.
 *
 * `upgrade` shells out to `npm` for the latest launcher, and the companion's
 * process often has none to run: a packaged app's PATH is not a terminal's, and
 * on Windows `npm` is a `.cmd` that a plain exec does not find. The registry
 * answers the same question over HTTPS. Null means it could not be reached, and
 * that is thrown, which is how `upgrade` already reads a failed `npm view`.
 */
export function registryNpm(latest: string | null, fallback: NpmLike): NpmLike {
  return (args, opts) => {
    if (args[0] === "view" && args[1] === LAUNCHER_PACKAGE && args[2] === "version") {
      if (latest === null) throw new Error("the npm registry could not be reached");
      return latest;
    }
    return fallback(args, opts);
  };
}

/** Where Cursor serves one architecture's tarball of one version. */
export function cursorTarball(version: string, arch: "x64" | "arm64"): string {
  return `https://${CURSOR_DOWNLOADS}/lab/${version}/linux/${arch}/agent-cli-package.tar.gz`;
}

async function latestCursor(fetchText: TextFetcher): Promise<string | null> {
  const script = await fetchText(CURSOR_INSTALLER);
  return /downloads\.cursor\.com\/lab\/([0-9][0-9A-Za-z.-]*)\//.exec(script)?.[1] ?? null;
}

async function cursorPins(version: string, { digest }: { digest: Digester }): Promise<TarballPins> {
  const [x64, arm64] = await Promise.all([
    digest(cursorTarball(version, "x64")),
    digest(cursorTarball(version, "arm64")),
  ]);
  return { x64, arm64 };
}

/** Where Antigravity serves one architecture's tarball of one build. */
export function antigravityTarball(version: string, build: string, arch: "x64" | "arm64"): string {
  const file = arch === "x64" ? "linux-x64/cli_linux_x64" : "linux-arm/cli_linux_arm64";
  return `https://${ANTIGRAVITY_DOWNLOADS}/${version}-${build}/${file}.tar.gz`;
}

/** Where npm serves one architecture's package of one version of Grok. */
export function grokTarball(version: string, arch: "x64" | "arm64"): string {
  return `https://${GROK_DOWNLOADS}${arch}/-/grok-linux-${arch}-${version}.tgz`;
}

export type HarnessDeps = {
  exists?: (file: string) => boolean;
  read?: (file: string) => string;
  write?: (file: string, content: string) => void;
  /** Runs `docker` where the install's containers are: this machine, or its distro. */
  runnerFor?: (installDir: string) => CommandRunner;
  fetchText?: TextFetcher;
  digest?: Digester;
  now?: () => Date;
  /**
   * The shipped templates/container/Dockerfile, which an add copies a block
   * out of. Main reads it from the packaged app's resources; the default reads
   * it from this checkout.
   */
  template?: () => string;
};

function checkoutTemplate(): string {
  return readFileSync(
    path.join(import.meta.dirname, "..", "..", "..", "templates", "container", "Dockerfile"),
    "utf8",
  );
}

/** The Dockerfile of the install at `dir`, whether or not it is there. */
export function dockerfileOf(dir: string, exists: (file: string) => boolean = existsSync): string {
  return path.join(deploymentDirOf(dir, exists).dir, "container", "Dockerfile");
}

/**
 * The check and the update, sharing what has been looked up.
 *
 * `latest` is remembered between checks, for as long as the companion runs. A
 * check that asks nothing of the network still shows the last answer, so the
 * page that opens after an update does not forget what "latest" was.
 */
export function createHarness(deps: HarnessDeps = {}) {
  const exists = deps.exists ?? existsSync;
  const read = deps.read ?? ((file: string) => readFileSync(file, "utf8"));
  const write =
    deps.write ?? ((file: string, content: string) => writeFileSync(file, content, "utf8"));
  const runnerFor = deps.runnerFor ?? (() => defaultCommandRunner);
  const fetchText = deps.fetchText ?? defaultFetchText;
  const digest = deps.digest ?? defaultDigest;
  const now = deps.now ?? (() => new Date());
  const template = deps.template ?? checkoutTemplate;

  const latest = new Map<HarnessName, string>();
  let latestLauncher: string | null = null;
  let latestAt: string | null = null;

  function dockerfileText(dir: string): { file: string; content: string | null } {
    const file = dockerfileOf(dir, exists);
    try {
      return { file, content: exists(file) ? read(file) : null };
    } catch {
      return { file, content: null };
    }
  }

  async function runningVersions(dir: string): Promise<
    | (Record<HarnessName, string | null> & {
        launcher: string | null;
        uid: number | null;
        unwritable: string[];
        tools: string[];
      })
    | null
  > {
    const deployment = resolveDeploymentCompose(deploymentDirOf(dir, exists).dir, exists);
    if ("kind" in deployment) return null;
    try {
      const result = await runCompose({
        deployment,
        args: VERSIONS_ARGV,
        runner: runnerFor(dir),
      });
      return result.code === 0
        ? {
            ...parseVersions(result.stdout),
            launcher: parseLauncherVersion(result.stdout),
            uid: parseUid(result.stdout),
            unwritable: parseUnwritable(result.stdout),
            tools: parseTools(result.stdout),
          }
        : null;
    } catch {
      return null;
    }
  }

  async function imageRunsAsRoot(dir: string): Promise<boolean | null> {
    const deployment = resolveDeploymentCompose(deploymentDirOf(dir, exists).dir, exists);
    if ("kind" in deployment) return null;
    const runner = runnerFor(dir);
    try {
      const named = await runCompose({ deployment, args: ["config", "--images"], runner });
      const image = named.code === 0 ? named.stdout.trim().split("\n")[0]?.trim() : undefined;
      if (image === undefined || image === "") return null;
      const inspected = await runner({
        file: "docker",
        args: ["image", "inspect", "--format", "{{.Config.User}}|", image],
      });
      if (inspected.code !== 0 || !inspected.stdout.includes("|")) return null;
      return isRootUser(inspected.stdout.trim().split("|")[0] ?? "");
    } catch {
      return null;
    }
  }

  async function logTail(dir: string): Promise<string[]> {
    const deployment = resolveDeploymentCompose(deploymentDirOf(dir, exists).dir, exists);
    if ("kind" in deployment) return [];
    try {
      const result = await runCompose({
        deployment,
        args: ["logs", "--tail", String(LOG_TAIL_FOR_AUTH), "--no-log-prefix", PHOEBE_SERVICE],
        runner: runnerFor(dir),
      });
      return result.code === 0 ? result.stdout.split("\n") : [];
    } catch {
      return [];
    }
  }

  async function stoppedContainer(
    dir: string,
  ): Promise<{ root: boolean | null; unwritable: string[]; tools: string[] | null }> {
    const nothing = { unwritable: [], tools: null };
    const root = await imageRunsAsRoot(dir);
    if (root !== false) return { root, ...nothing };
    const deployment = resolveDeploymentCompose(deploymentDirOf(dir, exists).dir, exists);
    if ("kind" in deployment) return { root, ...nothing };
    const runner = runnerFor(dir);
    try {
      const made = await runCompose({ deployment, args: ["ps", "-aq", PHOEBE_SERVICE], runner });
      if (made.code !== 0 || made.stdout.trim() === "") return { root, ...nothing };
      const probed = await runCompose({ deployment, args: UNWRITABLE_ARGV, runner });
      if (probed.code !== 0) return { root, ...nothing };
      return { root, unwritable: parseUnwritable(probed.stdout), tools: parseTools(probed.stdout) };
    } catch {
      return { root, ...nothing };
    }
  }

  return {
    async ownVolumes(dir: string): Promise<{ fixed: boolean; detail: string }> {
      const { content } = dockerfileText(dir);
      const user = content === null ? null : dockerfileUser(content);
      if (user === null || isRootUser(user) || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(user)) {
        return {
          fixed: false,
          detail: "The Dockerfile names no unprivileged user to give the volumes to.",
        };
      }
      const deployment = resolveDeploymentCompose(deploymentDirOf(dir, exists).dir, exists);
      if ("kind" in deployment) return { fixed: false, detail: "This install has no container." };
      try {
        const result = await runCompose({
          deployment,
          args: chownArgv(user),
          runner: runnerFor(dir),
        });
        return result.code === 0 && result.stdout.includes("done")
          ? {
              fixed: true,
              detail: `Everything under /data now belongs to ${user}, the user the container runs as. Nothing in the volumes was removed.`,
            }
          : {
              fixed: false,
              detail:
                (result.stderr || result.stdout).trim().split("\n").pop() ||
                "The volumes could not be handed over.",
            };
      } catch (error) {
        return { fixed: false, detail: error instanceof Error ? error.message : String(error) };
      }
    },

    async check(opts: { dir: string; running: boolean; lookUp: boolean }): Promise<HarnessReport> {
      const { file, content } = dockerfileText(opts.dir);
      const pins = content === null ? null : readHarnessPins(content);
      const [inContainer, stopped, tail] = await Promise.all([
        opts.running ? runningVersions(opts.dir) : Promise.resolve(null),
        opts.running || content === null ? Promise.resolve(null) : stoppedContainer(opts.dir),
        content === null ? Promise.resolve([]) : logTail(opts.dir),
        opts.lookUp
          ? Promise.all([
              ...HARNESS_NAMES.map(async (harness) => {
                const found = await latestVersion(harness, fetchText);
                if (found !== null) latest.set(harness, found);
              }),
              latestLauncherVersion(fetchText).then((found) => {
                if (found !== null) latestLauncher = found;
              }),
            ]).then(() => {
              latestAt = now().toISOString();
            })
          : Promise.resolve(),
      ]);

      const harnesses = HARNESS_NAMES.map((harness): HarnessFacts => {
        const pin: HarnessPin = pins?.[harness] ?? { kind: "absent" };
        const running = inContainer?.[harness] ?? null;
        const newest = latest.get(harness) ?? null;
        const current =
          pin.kind === "pinned" ? pin.version : pin.kind === "unpinned" ? running : null;
        return { harness, pin, running, latest: newest, behind: isBehind(current, newest) };
      });
      const launcherPin: HarnessPin =
        content === null ? { kind: "absent" } : readLauncherPin(content);
      const launcherRunning = inContainer?.launcher ?? null;
      return {
        dockerfile: content === null ? null : file,
        harnesses,
        launcher: {
          pin: launcherPin,
          running: launcherRunning,
          latest: latestLauncher,
          behind: isBehind(
            launcherPin.kind === "pinned"
              ? launcherPin.version
              : launcherPin.kind === "unpinned"
                ? launcherRunning
                : null,
            latestLauncher,
          ),
        },
        user: {
          root:
            inContainer !== null && inContainer.uid !== null
              ? inContainer.uid === 0
              : (stopped?.root ?? null),
          dockerfileDrops: content !== null && dockerfileDropsPrivileges(content),
          unwritable: inContainer?.unwritable ?? stopped?.unwritable ?? [],
        },
        auth: readClaudeAuth(tail),
        tools: Object.keys(TOOLS).map((tool) => {
          const has = inContainer?.tools ?? stopped?.tools ?? null;
          return {
            tool,
            inDockerfile: content !== null && readDockerfileTools(content).includes(tool),
            inContainer: has === null ? null : has.includes(tool),
          };
        }),
        containerAsked: inContainer !== null,
        latestAt,
      };
    },

    async apply(dir: string, harness: HarnessName): Promise<HarnessApplyOutcome> {
      const refused = (why: string): HarnessApplyOutcome => ({ kind: "refused", harness, why });
      if (!HARNESS_NAMES.includes(harness)) return refused(`${String(harness)} is not a harness`);
      const { file, content } = dockerfileText(dir);
      if (content === null) return refused(`there is no Dockerfile at ${file}`);
      const pin = readHarnessPins(content)[harness];
      if (pin.kind !== "pinned" || !SAFE_VERSION.test(pin.version)) {
        return refused("the Dockerfile pins no version of it to put there");
      }
      const deployment = resolveDeploymentCompose(deploymentDirOf(dir, exists).dir, exists);
      if ("kind" in deployment) return refused("this install has no container");
      const install = HARNESSES[harness];
      let result;
      try {
        result = await runCompose({
          deployment,
          args: applyArgv(
            harness,
            pin.version,
            install.package === null ? tarballPinsOf(content, install.tarball) : undefined,
          ),
          runner: runnerFor(dir),
        });
      } catch (error) {
        return refused(error instanceof Error ? error.message : String(error));
      }
      if (result.code !== 0) {
        const said = (result.stderr || result.stdout).trim().split("\n").pop() ?? "";
        return refused(said === "" ? "the container refused the install" : said);
      }
      const now = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?/.exec(result.stdout)?.[0] ?? null;
      return now === pin.version
        ? { kind: "applied", harness, version: pin.version }
        : refused(
            `the container's ${HARNESS_COMMANDS[harness]} answers ${now ?? "nothing"} after the switch`,
          );
    },

    addTool(dir: string, tool: string): ToolAddOutcome {
      const refused = (why: string): ToolAddOutcome => ({ kind: "refused", tool, why });
      const { file, content } = dockerfileText(dir);
      if (content === null) return refused(`there is no Dockerfile at ${file}`);
      const added = addToolLines(content, tool);
      if (!added.ok) return refused(added.why);
      try {
        write(file, added.content);
      } catch (error) {
        return refused(
          `${file} could not be written: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return { kind: "added", tool, file };
    },

    remove(dir: string, harness: HarnessName): HarnessRemoveOutcome {
      const refused = (why: string): HarnessRemoveOutcome => ({ kind: "refused", harness, why });
      if (!HARNESS_NAMES.includes(harness)) return refused(`${String(harness)} is not a harness`);
      const { file, content } = dockerfileText(dir);
      if (content === null) return refused(`there is no Dockerfile at ${file}`);
      const removal = removeHarness(content, harness);
      if (!removal.ok) return refused(removal.why);
      try {
        write(file, removal.content);
      } catch (error) {
        return refused(
          `${file} could not be written: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return { kind: "removed", harness, file };
    },

    async update(dir: string, update: HarnessUpdate): Promise<HarnessUpdateOutcome> {
      const { harness, version } = update;
      const refused = (why: string, instruction: string | null = null): HarnessUpdateOutcome => ({
        kind: "refused",
        harness,
        why,
        instruction,
      });
      if (!HARNESS_NAMES.includes(harness)) return refused(`${String(harness)} is not a harness`);
      if (!SAFE_VERSION.test(version)) return refused(`"${version}" is not a version`);

      const { file, content } = dockerfileText(dir);
      if (content === null) return refused(`there is no Dockerfile at ${file}`);
      const before = readHarnessPins(content)[harness];
      if (before.kind === "pinned" && before.version === version) {
        return { kind: "unchanged", harness, version };
      }

      const install = HARNESSES[harness];
      let pins: TarballPins | undefined;
      if (
        install.package === null &&
        (before.kind === "absent" || needsTarballPins(content, install.tarball))
      ) {
        try {
          pins = await install.tarball.pinsFor(version, { fetchText, digest });
        } catch (error) {
          return refused(
            `the tarballs for ${version} could not be fetched to pin their digests: ` +
              (error instanceof Error ? error.message : String(error)),
          );
        }
      }

      let shipped: string | undefined;
      if (before.kind === "absent") {
        try {
          shipped = template();
        } catch {
          shipped = undefined;
        }
      }
      const rewritten = rewriteHarnessPin(content, harness, version, pins, shipped);
      if (!rewritten.ok) return refused(rewritten.why, rewritten.instruction);
      try {
        write(file, rewritten.content);
      } catch (error) {
        return refused(
          `${file} could not be written: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return { kind: "moved", harness, from: rewritten.from, to: version, file };
    },
  };
}
