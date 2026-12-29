import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { brotliCompressSync } from "node:zlib";
import {
  keepProviderBlocks,
  providerBlocksIn,
  removeProviderBlock,
} from "../../../src/provider-install.ts";
import path from "node:path";
import { describe, expect, test } from "vite-plus/test";
import type { CommandRunner } from "../../../src/deployment-compose.ts";
import { providerBlock } from "../../../src/provider-install.ts";
import {
  HARNESSES,
  antigravityTarball,
  applyAntigravityScript,
  applyGrokScript,
  applyCursorScript,
  applyNpmScript,
  createHarness,
  cursorDigestsOf,
  dockerfileDropsPrivileges,
  dockerfileUser,
  isRootUser,
  cursorTarball,
  isBehind,
  latestLauncherVersion,
  latestVersion,
  needsCursorDigests,
  parseLauncherVersion,
  parseUid,
  parseUnwritable,
  parseVersions,
  readHarnessPins,
  addToolLines,
  parseTools,
  readDockerfileTools,
  readLauncherPin,
  registryNpm,
  removeHarness,
  rewriteHarnessPin,
} from "./harness.ts";

const SHIPPED = readFileSync(
  path.join(import.meta.dirname, "..", "..", "..", "templates", "container", "Dockerfile"),
  "utf8",
);

const TEMPLATE = [
  "FROM node:24-bookworm-slim",
  "ARG PHOEBE_AGENT_VERSION=0.13.2",
  "RUN npm install -g phoebe-agent@${PHOEBE_AGENT_VERSION}",
  "",
  "# Provider agent CLI.",
  "ARG CURSOR_AGENT_VERSION=2026.07.23-e383d2b",
  "ARG CURSOR_AGENT_SHA256_X64=aaaa",
  "ARG CURSOR_AGENT_SHA256_ARM64=bbbb",
  "RUN curl -fsSL -o /tmp/cursor-agent.tar.gz \\",
  '      "https://downloads.cursor.com/lab/${CURSOR_AGENT_VERSION}/linux/x64/agent-cli-package.tar.gz"',
  "# Claude Code:  RUN npm install -g @anthropic-ai/claude-code@<version>",
  "# Codex:        RUN npm install -g @openai/codex@<version>",
  "",
  "ENV HOME=/home/phoebe",
  "# Drop privileges.",
  "USER phoebe",
  "",
].join("\n");

describe("what a Dockerfile says about each harness", () => {
  test("the template pins Cursor and installs nothing else, whatever its comments suggest", () => {
    expect(readHarnessPins(TEMPLATE)).toEqual({
      cursor: { kind: "pinned", version: "2026.07.23-e383d2b" },
      claude: { kind: "absent" },
      codex: { kind: "absent" },
      pi: { kind: "absent" },
      opencode: { kind: "absent" },
      antigravity: { kind: "absent" },
      grok: { kind: "absent" },
    });
  });

  test("an npm harness is pinned by a version on the line or through an ARG", () => {
    const inline = `${TEMPLATE}RUN npm install -g @openai/codex@0.154.0\n`;
    const byArg = `${TEMPLATE}ARG CLAUDE_CODE_VERSION=2.1.228\nRUN npm install -g "@anthropic-ai/claude-code@\${CLAUDE_CODE_VERSION}"\n`;

    expect(readHarnessPins(inline).codex).toEqual({ kind: "pinned", version: "0.154.0" });
    expect(readHarnessPins(byArg).claude).toEqual({ kind: "pinned", version: "2.1.228" });
  });

  test("a bare package, a tag and an ARG nothing declares are all unpinned", () => {
    const bare = `${TEMPLATE}RUN npm install -g @anthropic-ai/claude-code @openai/codex@latest\n`;
    const dangling = `${TEMPLATE}RUN npm install -g @openai/codex@\${NOWHERE}\n`;

    expect(readHarnessPins(bare).claude).toEqual({ kind: "unpinned" });
    expect(readHarnessPins(bare).codex).toEqual({ kind: "unpinned" });
    expect(readHarnessPins(dangling).codex).toEqual({ kind: "unpinned" });
  });

  test("the vendor's installer pipe is Cursor with no pin", () => {
    expect(readHarnessPins("RUN curl https://cursor.com/install -fsS | bash\n").cursor).toEqual({
      kind: "unpinned",
    });
  });

  test("a package whose name only starts the same is another package", () => {
    expect(readHarnessPins("RUN npm install -g @openai/codex-extras@1.0.0\n").codex).toEqual({
      kind: "absent",
    });
  });
});

describe("what a Dockerfile says about the launcher", () => {
  test("the template pins it through its ARG", () => {
    expect(readLauncherPin(TEMPLATE)).toEqual({ kind: "pinned", version: "0.13.2" });
  });

  test("installed with no version is unpinned", () => {
    expect(readLauncherPin("RUN npm install -g phoebe-agent\n")).toEqual({ kind: "unpinned" });
  });

  test("a container that runs the engine from a mount installs none, whatever its paths are called", () => {
    expect(
      readLauncherPin(
        "# no `npm install -g phoebe-agent` here\nENV PHOEBE_ENGINE_DIR=/data/phoebe-agent\nCOPY . /opt/phoebe-agent\n",
      ),
    ).toEqual({ kind: "absent" });
  });
});

describe("who a container runs as", () => {
  test("the template's Dockerfile ends on its unprivileged user", () => {
    expect(dockerfileDropsPrivileges(TEMPLATE)).toBe(true);
  });

  test("the last USER decides, and none at all is root", () => {
    expect(dockerfileDropsPrivileges("FROM node:24\nRUN true\n")).toBe(false);
    expect(dockerfileDropsPrivileges("FROM node:24\nUSER phoebe\nUSER root\n")).toBe(false);
    expect(dockerfileDropsPrivileges("FROM node:24\nUSER root\nRUN true\nUSER 10001:10001\n")).toBe(
      true,
    );
    expect(dockerfileDropsPrivileges("FROM node:24\n# USER phoebe\n")).toBe(false);
  });

  test("root is root by name, by number, with a group, or by having no user", () => {
    for (const user of ["", "root", "0", "0:0", "root:root"]) expect(isRootUser(user)).toBe(true);
    for (const user of ["phoebe", "10001", "10001:10001"]) expect(isRootUser(user)).toBe(false);
  });

  test("the mount points it cannot write are read off the same output", () => {
    expect(parseUnwritable("uid|10001\nunwritable|/data/engine\nunwritable|/data/repos\n")).toEqual(
      ["/data/engine", "/data/repos"],
    );
    expect(parseUnwritable("uid|10001\n")).toEqual([]);
  });

  test("the Dockerfile's user is its last USER, without the group", () => {
    expect(dockerfileUser(TEMPLATE)).toBe("phoebe");
    expect(dockerfileUser("FROM node:24\nUSER 10001:10001\n")).toBe("10001");
    expect(dockerfileUser("FROM node:24\n")).toBeNull();
  });

  test("the uid is read off the probe's own line", () => {
    expect(parseUid("agent|1.2.3\nuid|0\n")).toBe(0);
    expect(parseUid("uid|10001\n")).toBe(10001);
    expect(parseUid("agent|1.2.3\n")).toBeNull();
  });
});

describe("upgrade's npm, answered from the registry", () => {
  const real = (args: readonly string[]) => `real:${args.join(" ")}`;

  test("answers the one question upgrade asks of the registry", () => {
    expect(registryNpm("0.14.1", real)(["view", "phoebe-agent", "version"])).toBe("0.14.1");
  });

  test("an unreachable registry throws, as a failed npm view does", () => {
    expect(() => registryNpm(null, real)(["view", "phoebe-agent", "version"])).toThrow(
      /could not be reached/,
    );
  });

  test("everything else goes to the real npm", () => {
    expect(registryNpm("0.14.1", real)(["ls", "-g", "--json"])).toBe("real:ls -g --json");
    expect(registryNpm("0.14.1", real)(["view", "left-pad", "version"])).toBe(
      "real:view left-pad version",
    );
  });

  test("the latest launcher is the registry's, and null when it cannot be had", async () => {
    const asked: string[] = [];
    expect(
      await latestLauncherVersion((url) => {
        asked.push(url);
        return Promise.resolve('{"version":"0.14.1"}');
      }),
    ).toBe("0.14.1");
    expect(asked).toEqual(["https://registry.npmjs.org/phoebe-agent/latest"]);
    expect(await latestLauncherVersion(() => Promise.reject(new Error("offline")))).toBeNull();
  });
});

describe("pinning a harness", () => {
  test("moves the ARG it is installed through, and says what it was", () => {
    const before = `${TEMPLATE}ARG CLAUDE_CODE_VERSION=2.1.228\nRUN npm install -g "@anthropic-ai/claude-code@\${CLAUDE_CODE_VERSION}"\n`;
    const out = rewriteHarnessPin(before, "claude", "2.1.287");

    expect(out).toMatchObject({ ok: true, from: "2.1.228" });
    if (!out.ok) return;
    expect(out.content).toContain("ARG CLAUDE_CODE_VERSION=2.1.287");
    expect(out.content).toContain('"@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"');
  });

  test("gives a bare package a version, and leaves its neighbour on the line alone", () => {
    const before = `${TEMPLATE}RUN npm install -g @anthropic-ai/claude-code @openai/codex\n`;
    const out = rewriteHarnessPin(before, "claude", "2.1.287");

    expect(out).toMatchObject({ ok: true, from: null });
    if (!out.ok) return;
    expect(out.content).toContain(
      "RUN npm install -g @anthropic-ai/claude-code@2.1.287 @openai/codex\n",
    );
    expect(out.content).toContain(
      "# Claude Code:  RUN npm install -g @anthropic-ai/claude-code@<version>",
    );
  });

  test("replaces a version written on the line", () => {
    const out = rewriteHarnessPin(
      `${TEMPLATE}RUN npm install -g @openai/codex@0.154.0\n`,
      "codex",
      "0.160.0",
    );

    expect(out).toMatchObject({ ok: true, from: "0.154.0" });
    if (out.ok) expect(out.content).toContain("RUN npm install -g @openai/codex@0.160.0\n");
  });

  test("adds one the Dockerfile lacks as the template's block, beside the global install already there", () => {
    const out = rewriteHarnessPin(TEMPLATE, "claude", "2.1.287", undefined, SHIPPED);

    expect(out).toMatchObject({ ok: true, from: null });
    if (!out.ok) return;
    const lines = out.content.split("\n");
    const at = lines.indexOf("RUN npm install -g phoebe-agent@${PHOEBE_AGENT_VERSION}");
    expect(lines.slice(at + 1, at + 3)).toEqual(["", "# phoebe:provider claude"]);
    expect(providerBlock(out.content, "claude")).toEqual(
      providerBlock(SHIPPED, "claude")!.map((line) =>
        line.startsWith("ARG CLAUDE_CODE_VERSION=") ? "ARG CLAUDE_CODE_VERSION=2.1.287" : line,
      ),
    );
    expect(out.content.indexOf("claude-code@$")).toBeLessThan(out.content.indexOf("ENV HOME="));
    expect(readHarnessPins(out.content).claude).toEqual({ kind: "pinned", version: "2.1.287" });
  });

  test("with no global install to sit beside, goes above the drop to the unprivileged user", () => {
    const out = rewriteHarnessPin(
      "FROM node:24\n# Drop privileges.\nUSER phoebe\n",
      "codex",
      "0.160.0",
      undefined,
      SHIPPED,
    );

    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const lines = out.content.split("\n");
    expect(lines[1]).toBe("# phoebe:provider codex");
    const drop = lines.indexOf("# Drop privileges.");
    expect(lines.slice(drop - 2, drop)).toEqual(["# phoebe:end-provider codex", ""]);
    expect(out.content).toContain("ARG CODEX_VERSION=0.160.0\n");
  });

  test("pi is added as its block, moved to another version, and removed", () => {
    const added = rewriteHarnessPin(TEMPLATE, "pi", "1.11.0", undefined, SHIPPED);
    expect(added).toMatchObject({ ok: true, from: null });
    if (!added.ok) return;
    expect(readHarnessPins(added.content).pi).toEqual({ kind: "pinned", version: "1.11.0" });

    const moved = rewriteHarnessPin(added.content, "pi", "1.12.0");
    expect(moved).toMatchObject({ ok: true, from: "1.11.0" });
    if (!moved.ok) return;
    expect(moved.content).toContain("ARG PI_CODING_AGENT_VERSION=1.12.0\n");

    expect(removeHarness(moved.content, "pi")).toEqual({ ok: true, content: TEMPLATE });
  });

  test("a Dockerfile with nowhere to put it is refused with where to get the block", () => {
    const out = rewriteHarnessPin("FROM node:24\n", "codex", "0.160.0", undefined, SHIPPED);

    expect(out).toMatchObject({ ok: false });
    if (!out.ok) {
      expect(out.instruction).toContain("phoebe init --providers codex");
      expect(out.instruction).toContain("CODEX_VERSION=0.160.0");
    }
  });

  test("without the template there is no block to add, and the refusal says where to get one", () => {
    const out = rewriteHarnessPin(TEMPLATE, "claude", "2.1.287");

    expect(out).toMatchObject({ ok: false });
    if (!out.ok) expect(out.instruction).toContain("phoebe init --providers claude");
  });

  test("Cursor's version and both digests move together", () => {
    expect(needsCursorDigests(TEMPLATE)).toBe(true);
    const out = rewriteHarnessPin(TEMPLATE, "cursor", "2026.10.01-e373342", {
      x64: "1111",
      arm64: "2222",
    });

    expect(out).toMatchObject({ ok: true, from: "2026.07.23-e383d2b" });
    if (!out.ok) return;
    expect(out.content).toContain("ARG CURSOR_AGENT_VERSION=2026.10.01-e373342\n");
    expect(out.content).toContain("ARG CURSOR_AGENT_SHA256_X64=1111\n");
    expect(out.content).toContain("ARG CURSOR_AGENT_SHA256_ARM64=2222\n");
    expect(rewriteHarnessPin(TEMPLATE, "cursor", "2026.10.01-e373342")).toMatchObject({
      ok: false,
    });
  });

  test("a Dockerfile without the Cursor block has no pin to move", () => {
    expect(
      rewriteHarnessPin("FROM node:24\nUSER phoebe\n", "cursor", "2026.10.01-x"),
    ).toMatchObject({ ok: false });
  });

  test("keeps the file's line endings", () => {
    const crlf = TEMPLATE.replace(/\n/g, "\r\n");
    const out = rewriteHarnessPin(crlf, "claude", "2.1.287", undefined, SHIPPED);

    expect(out.ok && !/[^\r]\n/.test(out.content)).toBe(true);
  });
});

describe("adding Cursor where there is none, and taking a harness out", () => {
  const BARE = [
    "FROM node:24-bookworm-slim",
    "ARG PHOEBE_AGENT_VERSION=0.13.2",
    "RUN npm install -g phoebe-agent@${PHOEBE_AGENT_VERSION}",
    "",
    "ENV HOME=/home/phoebe",
    "USER phoebe",
    "",
  ].join("\n");

  test("a block added to a Claude-only scaffold lands outside Claude's block", () => {
    const claudeOnly = keepProviderBlocks(SHIPPED, ["claude"]);
    const added = rewriteHarnessPin(
      claudeOnly,
      "cursor",
      "2026.10.01-e373342",
      { x64: "1111", arm64: "2222" },
      SHIPPED,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    const removed = removeProviderBlock(added.content, "claude");
    expect(removed).not.toBeNull();
    expect(providerBlocksIn(removed!)).toEqual(["cursor"]);
  });

  test("Cursor is added as the scaffold's whole block, digests and all", () => {
    const out = rewriteHarnessPin(
      BARE,
      "cursor",
      "2026.10.01-e373342",
      { x64: "1111", arm64: "2222" },
      SHIPPED,
    );

    expect(out).toMatchObject({ ok: true, from: null });
    if (!out.ok) return;
    expect(out.content).toContain("ARG CURSOR_AGENT_VERSION=2026.10.01-e373342");
    expect(out.content).toContain("ARG CURSOR_AGENT_SHA256_X64=1111");
    expect(out.content).toContain("ARG CURSOR_AGENT_SHA256_ARM64=2222");
    expect(out.content).toContain("sha256sum -c -");
    expect(out.content).toContain("chmod 0711 /opt/cursor-agent/node");
    expect(out.content).toContain("ln -s /opt/cursor-agent/cursor-agent /usr/local/bin/agent");
    expect(readHarnessPins(out.content).cursor).toEqual({
      kind: "pinned",
      version: "2026.10.01-e373342",
    });
    expect(out.content.indexOf("cursor-agent")).toBeLessThan(out.content.indexOf("USER phoebe"));
    expect(
      rewriteHarnessPin(BARE, "cursor", "2026.10.01-e373342", undefined, SHIPPED),
    ).toMatchObject({ ok: false });
  });

  test("an npm harness this file added comes out whole, leaving the file as it was", () => {
    const added = rewriteHarnessPin(BARE, "claude", "2.1.292", undefined, SHIPPED);
    if (!added.ok) throw new Error("not added");

    const removed = removeHarness(added.content, "claude");

    expect(removed).toEqual({ ok: true, content: BARE });
  });

  test("Cursor this file added comes out whole too", () => {
    const added = rewriteHarnessPin(
      BARE,
      "cursor",
      "2026.10.01-e373342",
      { x64: "1", arm64: "2" },
      SHIPPED,
    );
    if (!added.ok) throw new Error("not added");

    const removed = removeHarness(added.content, "cursor");

    expect(removed).toEqual({ ok: true, content: BARE });
  });

  test("the scaffold's own Cursor block comes out, and its comments stay", () => {
    const removed = removeHarness(TEMPLATE, "cursor");

    expect(removed.ok).toBe(true);
    if (!removed.ok) return;
    expect(readHarnessPins(removed.content).cursor).toEqual({ kind: "absent" });
    expect(removed.content).not.toContain("CURSOR_AGENT");
    expect(removed.content).not.toContain("downloads.cursor.com");
    expect(removed.content).toContain("# Provider agent CLI.");
    expect(removed.content).toContain("RUN npm install -g phoebe-agent@${PHOEBE_AGENT_VERSION}");
    expect(removed.content).toContain("USER phoebe");
  });

  test("the shipped OpenCode block is a pinned install, not the flag that allows its script", () => {
    const pin = readHarnessPins(SHIPPED).opencode;
    expect(pin).toEqual({ kind: "pinned", version: expect.stringMatching(/^\d+\.\d+\.\d+$/) });

    const added = rewriteHarnessPin(BARE, "opencode", "1.20.0", undefined, SHIPPED);
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    expect(readHarnessPins(added.content).opencode).toEqual({ kind: "pinned", version: "1.20.0" });
    const moved = rewriteHarnessPin(added.content, "opencode", "1.21.0");
    expect(moved.ok && readHarnessPins(moved.content).opencode).toEqual({
      kind: "pinned",
      version: "1.21.0",
    });
    expect(moved.ok && moved.content).toContain("--allow-scripts=opencode-ai ");
    const removed = removeHarness(added.content, "opencode");
    expect(removed.ok && removed.content).not.toContain("opencode");
  });

  test("an unmarked OpenCode install comes off whole, its allow flag with it", () => {
    const own = `${BARE}RUN npm install -g --allow-scripts=opencode-ai opencode-ai@1.19.6\n`;
    const removed = removeHarness(own, "opencode");
    expect(removed.ok && removed.content).not.toContain("opencode");
  });

  test("a quoted allow flag is not read as the package it names", () => {
    const own = `${BARE}ARG OPENCODE_VERSION=1.19.6\nRUN npm install -g --allow-scripts="opencode-ai" "opencode-ai@\${OPENCODE_VERSION}"\n`;
    expect(readHarnessPins(own).opencode).toEqual({ kind: "pinned", version: "1.19.6" });

    const moved = rewriteHarnessPin(own, "opencode", "1.20.0");
    expect(moved.ok && moved.content).toContain("ARG OPENCODE_VERSION=1.20.0\n");
    expect(moved.ok && moved.content).toContain('--allow-scripts="opencode-ai" ');

    const removed = removeHarness(own, "opencode");
    expect(removed.ok && removed.content).not.toContain("opencode");
  });

  test("a marked block comes out whole, the Codex launcher's chmod with it", () => {
    const removed = removeHarness(SHIPPED, "codex");

    expect(removed.ok).toBe(true);
    if (!removed.ok) return;
    expect(providerBlock(removed.content, "codex")).toBeNull();
    expect(removed.content).not.toContain("codex_bin");
    expect(providerBlock(removed.content, "claude")).toEqual(providerBlock(SHIPPED, "claude"));
  });

  test("a package on a line with others comes off the line, and the line stays", () => {
    const removed = removeHarness(
      `${BARE}RUN npm install -g @anthropic-ai/claude-code @openai/codex@0.160.0\n`,
      "claude",
    );

    expect(removed.ok).toBe(true);
    if (removed.ok) {
      expect(removed.content).toContain("RUN npm install -g @openai/codex@0.160.0\n");
      expect(readHarnessPins(removed.content)).toMatchObject({
        claude: { kind: "absent" },
        codex: { kind: "pinned", version: "0.160.0" },
      });
    }
  });

  test("a package the Dockerfile does not install cannot be removed", () => {
    expect(removeHarness(BARE, "codex")).toEqual({
      ok: false,
      why: "the Dockerfile does not install it",
    });
  });

  test("an ARG another line still uses stays", () => {
    const shared = `${BARE}ARG V=1.0.0\nRUN npm install -g @openai/codex@\${V}\nRUN echo \${V}\n`;

    const removed = removeHarness(shared, "codex");

    expect(removed.ok && removed.content).toContain("ARG V=1.0.0");
    expect(removed.ok && removed.content).not.toContain("@openai/codex");
  });
});

describe("the tools a config's commands start with", () => {
  test("are read off the probe's lines", () => {
    expect(parseTools("uid|10001\ntool|vp\ntool|pnpm\n")).toEqual(["vp", "pnpm"]);
    expect(parseTools("uid|10001\ntool|make\n")).toEqual([]);
  });

  test("the Dockerfile says which it installs", () => {
    expect(readDockerfileTools(TEMPLATE)).toEqual([]);
    expect(
      readDockerfileTools(`${TEMPLATE}RUN corepack enable\nRUN npm install -g vite-plus\n`),
    ).toEqual(["vp", "pnpm", "yarn"]);
    expect(readDockerfileTools("# RUN npm install -g vite-plus\n")).toEqual([]);
  });

  test("a tool's install goes in beside the global installs, once", () => {
    const added = addToolLines(TEMPLATE, "vp");

    expect(added.ok).toBe(true);
    if (!added.ok) return;
    expect(added.content).toContain("RUN npm install -g vite-plus");
    expect(added.content.indexOf("vite-plus")).toBeLessThan(added.content.indexOf("USER phoebe"));
    expect(readDockerfileTools(added.content)).toEqual(["vp"]);
    expect(addToolLines(added.content, "vp")).toMatchObject({ ok: false });
    expect(addToolLines(TEMPLATE, "make")).toMatchObject({ ok: false });
  });
});

describe("behind or not", () => {
  test("compares the numbers, for npm versions and Cursor's dated builds alike", () => {
    expect(isBehind("2.1.228", "2.1.287")).toBe(true);
    expect(isBehind("2.1.287", "2.1.287")).toBe(false);
    expect(isBehind("2.2.0", "2.1.287")).toBe(false);
    expect(isBehind("2026.07.23-e383d2b", "2026.10.01-e373342")).toBe(true);
    expect(isBehind("2026.10.01-aaaaaaa", "2026.10.01-e373342")).toBe(true);
  });

  test("says nothing when either side is unknown", () => {
    expect(isBehind(null, "1.0.0")).toBeNull();
    expect(isBehind("1.0.0", null)).toBeNull();
    expect(isBehind("nightly", "1.0.0")).toBeNull();
  });
});

describe("what the container answered", () => {
  test("reads a version out of each CLI's own way of printing one", () => {
    expect(
      parseVersions(
        "agent|2026.07.23-e383d2b\nclaude|2.1.269 (Claude Code)\ncodex|codex-cli 0.154.0\npi|1.12.0\nopencode|1.19.6\nagy|1.6.4\ngrok|grok 1.0.121 (29e2cd0dffd3)\n",
      ),
    ).toEqual({
      cursor: "2026.07.23-e383d2b",
      claude: "2.1.269",
      codex: "0.154.0",
      pi: "1.12.0",
      opencode: "1.19.6",
      antigravity: "1.6.4",
      grok: "1.0.121",
    });
  });

  test("the launcher's version is read off the same output", () => {
    expect(parseLauncherVersion("agent|1.2.3\nphoebe-agent|0.13.0\n")).toBe("0.13.0");
    expect(parseLauncherVersion("agent|1.2.3\nphoebe-agent|\n")).toBeNull();
    expect(parseLauncherVersion("agent|1.2.3\n")).toBeNull();
  });

  test("a CLI the container lacks, or one that printed nothing, is null", () => {
    expect(parseVersions("agent|\nclaude|\n")).toEqual({
      cursor: null,
      claude: null,
      codex: null,
      pi: null,
      opencode: null,
      antigravity: null,
      grok: null,
    });
  });
});

describe("the newest published version", () => {
  test("is the registry's latest for an npm harness", async () => {
    const asked: string[] = [];
    const version = await latestVersion("claude", (url) => {
      asked.push(url);
      return Promise.resolve('{"name":"@anthropic-ai/claude-code","version":"2.1.287"}');
    });

    expect(version).toBe("2.1.287");
    expect(asked).toEqual(["https://registry.npmjs.org/@anthropic-ai/claude-code/latest"]);
  });

  test("is the build Cursor's installer would fetch, read out of it and never run", async () => {
    const version = await latestVersion("cursor", () =>
      Promise.resolve(
        'DOWNLOAD_URL="https://downloads.cursor.com/lab/2026.10.01-e373342/${OS}/${ARCH}/agent-cli-package.tar.gz"\n',
      ),
    );

    expect(version).toBe("2026.10.01-e373342");
  });

  test("is null when the lookup fails or answers with something that is not a version", async () => {
    expect(await latestVersion("codex", () => Promise.reject(new Error("offline")))).toBeNull();
    expect(
      await latestVersion("codex", () => Promise.resolve('{"version":"1.0.0 && rm -rf /"}')),
    ).toBeNull();
  });
});

const WRAPPER =
  '#!/bin/sh\nif [ -n "${ANTHROPIC_AUTH_TOKEN:-}" ]; then export ANTHROPIC_BASE_URL=http://proxy:8080; fi\nexec /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js "$@"\n';

function applyBox() {
  const top = mkdtempSync(path.join(tmpdir(), "phoebe-apply-"));
  const bin = path.join(top, "bin");
  const root = path.join(top, "root");
  const tools = path.join(top, "tools");
  const tarball = path.join(top, "cursor.tar.gz");
  const called = path.join(top, "called");
  const broken = path.join(top, "broken");
  mkdirSync(bin);
  mkdirSync(tools);
  const stub = (name: string, body: string) =>
    writeFileSync(path.join(tools, name), `#!/bin/sh\necho ${name} >>"${called}"\n${body}\n`, {
      mode: 0o755,
    });
  stub(
    "npm",
    [
      'p="$4"; v="${5##*@}"; mkdir -p "$p/bin"',
      `if [ "$6" = "--allow-scripts=\${5%@*}" ] && [ ! -e "${broken}" ]; then says="echo '$v (fake)'"; else says="exit 1"; fi`,
      'for h in claude codex opencode; do printf \'#!/bin/sh\\n%s\\n\' "$says" >"$p/bin/$h"; chmod +x "$p/bin/$h"; done',
    ].join("\n"),
  );
  stub("curl", `cp "${tarball}" "$3"`);
  const pkg = path.join(top, "dist-package");
  mkdirSync(pkg);
  writeFileSync(path.join(pkg, "cursor-agent"), '#!/bin/sh\necho "2026.10.01-e373342"\n', {
    mode: 0o755,
  });
  writeFileSync(path.join(pkg, "node"), "", { mode: 0o755 });
  spawnSync("tar", ["-czf", tarball, "-C", top, "dist-package"]);
  return {
    bin,
    root,
    npmPaths: { binDir: bin, installRoot: root },
    cursorPaths: { binDir: bin, installRoot: root },
    called: () => (existsSync(called) ? readFileSync(called, "utf8").trim().split("\n") : []),
    run(script: string, args: readonly string[]) {
      const done = spawnSync("sh", ["-c", script, "sh", ...args], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${tools}:${process.env.PATH ?? ""}` },
      });
      return { code: done.status ?? 1, stdout: done.stdout, stderr: done.stderr };
    },
    breakInstalls: () => writeFileSync(broken, ""),
    mendInstalls: () => rmSync(broken),
    remove: () => rmSync(top, { recursive: true, force: true }),
  };
}

describe.runIf(process.platform === "linux")(
  "the apply scripts, run against stand-in directories",
  () => {
    const CLAUDE = ["claude", "@anthropic-ai/claude-code", "2.1.336"];
    const CURSOR = ["2026.10.01-e373342", "", ""];

    test("a wrapper the image put over claude is left alone, and nothing is installed", () => {
      const box = applyBox();
      const wrapper = path.join(box.bin, "claude");
      writeFileSync(wrapper, WRAPPER, { mode: 0o755 });

      const result = box.run(applyNpmScript(box.npmPaths), CLAUDE);

      expect(result.code).not.toBe(0);
      expect(result.stderr).toBe(
        `${wrapper} is a file, not a symlink: the image wraps claude, so change its version in the image\n`,
      );
      expect(readFileSync(wrapper, "utf8")).toBe(WRAPPER);
      expect(lstatSync(wrapper).isSymbolicLink()).toBe(false);
      expect(existsSync(box.root)).toBe(false);
      expect(box.called()).toEqual([]);
      box.remove();
    });

    test("a symlinked claude, as in the stock image, is pointed at the new version", () => {
      const box = applyBox();
      const link = path.join(box.bin, "claude");
      symlinkSync("/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js", link);

      const result = box.run(applyNpmScript(box.npmPaths), CLAUDE);

      expect(result).toMatchObject({ code: 0, stdout: "2.1.336 (fake)\n" });
      expect(readlinkSync(link)).toBe(path.join(box.root, "claude-2.1.336", "bin", "claude"));
      expect(existsSync(`${link}.new`)).toBe(false);
      box.remove();
    });

    test("a claude that is not there yet is linked in", () => {
      const box = applyBox();

      const result = box.run(applyNpmScript(box.npmPaths), CLAUDE);

      expect(result).toMatchObject({ code: 0, stdout: "2.1.336 (fake)\n" });
      expect(readlinkSync(path.join(box.bin, "claude"))).toBe(
        path.join(box.root, "claude-2.1.336", "bin", "claude"),
      );
      box.remove();
    });

    test("an install that does not run leaves the old command, and a retry installs again", () => {
      const box = applyBox();
      const link = path.join(box.bin, "opencode");
      symlinkSync("/usr/local/lib/node_modules/opencode-ai/bin/opencode.exe", link);
      const opencode = ["opencode", "opencode-ai", "1.20.0"];
      box.breakInstalls();

      const refused = box.run(applyNpmScript(box.npmPaths), opencode);

      expect(refused.code).not.toBe(0);
      expect(refused.stderr).toBe("opencode-ai@1.20.0 installed, but opencode does not run\n");
      expect(readlinkSync(link)).toBe("/usr/local/lib/node_modules/opencode-ai/bin/opencode.exe");

      box.mendInstalls();
      mkdirSync(path.join(box.root, "opencode-1.20.0", "bin"), { recursive: true });
      writeFileSync(
        path.join(box.root, "opencode-1.20.0", "bin", "opencode"),
        "#!/bin/sh\nexit 1\n",
        {
          mode: 0o755,
        },
      );

      const retried = box.run(applyNpmScript(box.npmPaths), opencode);

      expect(retried).toMatchObject({ code: 0, stdout: "1.20.0 (fake)\n" });
      expect(readlinkSync(link)).toBe(path.join(box.root, "opencode-1.20.0", "bin", "opencode"));
      box.remove();
    });

    test.each(["agent", "cursor-agent"])(
      "a wrapper over %s stops Cursor before anything is downloaded",
      (name) => {
        const box = applyBox();
        const wrapper = path.join(box.bin, name);
        writeFileSync(wrapper, WRAPPER, { mode: 0o755 });
        const other = path.join(box.bin, name === "agent" ? "cursor-agent" : "agent");
        symlinkSync("/opt/cursor-agent/cursor-agent", other);

        const result = box.run(applyCursorScript(box.cursorPaths), CURSOR);

        expect(result.code).not.toBe(0);
        expect(result.stderr).toBe(
          `${wrapper} is a file, not a symlink: the image wraps ${name}, so change its version in the image\n`,
        );
        expect(readFileSync(wrapper, "utf8")).toBe(WRAPPER);
        expect(readlinkSync(other)).toBe("/opt/cursor-agent/cursor-agent");
        expect(existsSync(box.root)).toBe(false);
        expect(box.called()).toEqual([]);
        box.remove();
      },
    );

    describe("Antigravity", () => {
      const release = () => {
        const box = applyBox();
        const paths = { binDir: box.bin, installRoot: box.root };
        const dir = path.join(path.dirname(box.bin), "agy-package");
        mkdirSync(dir);
        writeFileSync(path.join(dir, "antigravity"), "#!/bin/sh\necho 1.6.9\n", { mode: 0o755 });
        const tarball = path.join(path.dirname(box.bin), "cursor.tar.gz");
        spawnSync("tar", ["-czf", tarball, "-C", dir, "antigravity"]);
        const sha = createHash("sha256").update(readFileSync(tarball)).digest("hex");
        const link = path.join(box.bin, "agy");
        return { box, sha, link, apply: applyAntigravityScript(paths) };
      };

      test("a tarball that matches its digest is installed and linked as agy", () => {
        const { box, sha, link, apply } = release();
        expect(box.run(apply, ["1.6.9", "77", sha, sha])).toMatchObject({
          code: 0,
          stdout: "1.6.9\n",
        });
        expect(readlinkSync(link)).toBe(
          path.join(box.root, "antigravity-cli-1.6.9-77", "antigravity"),
        );
        box.remove();
      });

      test("one that does not match is not installed", () => {
        const { box, link, apply } = release();
        const wrong = "0".repeat(64);
        expect(box.run(apply, ["1.6.9", "77", wrong, wrong]).code).not.toBe(0);
        expect(existsSync(link)).toBe(false);
        expect(existsSync(box.root)).toBe(false);
        box.remove();
      });

      test("without a build number or a digest, nothing is downloaded", () => {
        const { box, sha, apply } = release();
        for (const args of [
          ["1.6.9", "", sha, sha],
          ["1.6.9", "77", "", ""],
        ]) {
          expect(box.run(apply, args).stderr).toContain("pins no build number or digest");
        }
        expect(box.called()).toEqual([]);
        box.remove();
      });
    });

    describe("Grok", () => {
      const release = (binary = "#!/bin/sh\necho 'grok 1.0.130 (abc)'\n") => {
        const box = applyBox();
        const top = path.dirname(box.bin);
        const dir = path.join(top, "package", "bin");
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, "grok.br"), brotliCompressSync(binary));
        const tarball = path.join(top, "cursor.tar.gz");
        spawnSync("tar", ["-czf", tarball, "-C", top, "package"]);
        const sha = createHash("sha256").update(readFileSync(tarball)).digest("hex");
        const link = path.join(box.bin, "grok");
        const apply = applyGrokScript({ binDir: box.bin, installRoot: box.root });
        return { box, sha, link, apply };
      };

      test("a tarball that matches its digest is unpacked and linked as grok", () => {
        const { box, sha, link, apply } = release();
        expect(box.run(apply, ["1.0.130", sha, sha])).toMatchObject({
          code: 0,
          stdout: "grok 1.0.130 (abc)\n",
        });
        const installed = path.join(box.root, "grok-cli-1.0.130");
        expect(readlinkSync(link)).toBe(path.join(installed, "grok"));
        expect(readdirSync(installed)).toEqual(["grok"]);
        box.remove();
      });

      test("one that cannot run leaves the old grok and is fetched again on retry", () => {
        const { box, sha, link, apply } = release("#!/bin/sh\nexit 1\n");
        symlinkSync("/opt/grok-cli-1.0.121/grok", link);
        expect(box.run(apply, ["1.0.130", sha, sha]).code).not.toBe(0);
        expect(box.run(apply, ["1.0.130", sha, sha]).code).not.toBe(0);
        expect(readlinkSync(link)).toBe("/opt/grok-cli-1.0.121/grok");
        expect(box.called()).toEqual(["curl", "curl"]);
        box.remove();
      });

      test("one that does not match, or has no digest pinned, is not installed", () => {
        const { box, link, apply } = release();
        expect(box.run(apply, ["1.0.130", "", ""]).stderr).toContain("pins no digest for Grok");
        expect(box.called()).toEqual([]);
        const wrong = "0".repeat(64);
        expect(box.run(apply, ["1.0.130", wrong, wrong]).code).not.toBe(0);
        expect(existsSync(link)).toBe(false);
        expect(existsSync(box.root)).toBe(false);
        box.remove();
      });
    });

    test("symlinked or missing Cursor commands are both pointed at the new version", () => {
      const box = applyBox();
      mkdirSync(box.root);
      symlinkSync("/opt/cursor-agent/cursor-agent", path.join(box.bin, "agent"));

      const result = box.run(applyCursorScript(box.cursorPaths), CURSOR);

      expect(result).toMatchObject({ code: 0, stdout: "2026.10.01-e373342\n" });
      const target = path.join(box.root, "cursor-agent-2026.10.01-e373342", "cursor-agent");
      expect(readlinkSync(path.join(box.bin, "agent"))).toBe(target);
      expect(readlinkSync(path.join(box.bin, "cursor-agent"))).toBe(target);
      expect(box.called()).toEqual(["curl"]);
      box.remove();
    });
  },
);

const SHA512 = { amd64: "a".repeat(128), arm64: "b".repeat(128) };

function antigravityManifest(
  versions: { amd64: string; arm64: string } = { amd64: "1.6.9-77", arm64: "1.6.9-77" },
) {
  return (url: string): string => {
    const arch = url.includes("arm64") ? "arm64" : "amd64";
    const [version, build] = versions[arch].split("-") as [string, string];
    return JSON.stringify({
      version,
      url: antigravityTarball(version, build, arch === "arm64" ? "arm64" : "x64"),
      sha512: SHA512[arch],
    });
  };
}

function grokManifest(url: string): string {
  if (url.endsWith("/@xai-official/grok/latest")) return '{"version":"1.0.130"}';
  const sha512 = url.includes("arm64") ? SHA512.arm64 : SHA512.amd64;
  const integrity = `sha512-${Buffer.from(sha512, "hex").toString("base64")}`;
  return JSON.stringify({ version: "1.0.130", dist: { integrity } });
}

const TEMPLATE_WITHOUT_CURSOR = (() => {
  const removed = removeHarness(TEMPLATE, "cursor");
  if (!removed.ok) throw new Error(removed.why);
  return removed.content;
})();

describe("the check and the update", () => {
  const DIR = path.resolve("/repos/ws");
  const DOCKERFILE = path.join(DIR, "container", "Dockerfile");
  const COMPOSE = path.join(DIR, "container", "compose.yml");
  const WITH_CLAUDE = `${TEMPLATE}ARG CLAUDE_CODE_VERSION=2.1.228\nRUN npm install -g "@anthropic-ai/claude-code@\${CLAUDE_CODE_VERSION}"\n`;

  function setup(
    content: string | null = WITH_CLAUDE,
    uid = 10001,
    imageUser = "phoebe",
    unwritable: string[] = [],
    started = true,
    log: string[] = ["[phoebe] boot: ok"],
    applying?: CommandRunner,
    manifests: (url: string) => string = antigravityManifest(),
  ) {
    const files = new Map<string, string>([[COMPOSE, "services: {}\n"]]);
    if (content !== null) files.set(DOCKERFILE, content);
    const fetched: string[] = [];
    const digested: string[] = [];
    const checkedAgainst: (string | undefined)[] = [];
    const ran: (readonly string[])[] = [];
    const runner: CommandRunner = (spec) => {
      ran.push(spec.args);
      if (spec.args.includes("logs")) {
        return Promise.resolve({ code: 0, stdout: log.join("\n") + "\n", stderr: "" });
      }
      if (applying !== undefined && spec.args.includes("-u")) return applying(spec);
      const applied = spec.args.includes("-u")
        ? spec.args.at(-3) === "claude"
          ? "2.1.228 (Claude Code)\n"
          : "2026.07.23-e383d2b\n"
        : null;
      return Promise.resolve({
        code: 0,
        stdout:
          applied ??
          (spec.args.includes("--images")
            ? "phoebe-runtime:latest\n"
            : spec.args.includes("inspect")
              ? `${imageUser}|\n`
              : spec.args.includes("-aq")
                ? started
                  ? "bd430af485a9\n"
                  : ""
                : spec.args.includes("--user")
                  ? "done\n"
                  : spec.args.includes("run")
                    ? unwritable.map((dir) => `unwritable|${dir}\n`).join("")
                    : `agent|2026.07.23-e383d2b\nclaude|2.1.228 (Claude Code)\ncodex|\nphoebe-agent|0.13.0\nuid|${uid}\n`),
        stderr: "",
      });
    };
    const harness = createHarness({
      exists: (file) => files.has(file),
      read: (file) => files.get(file) ?? "",
      write: (file, text) => void files.set(file, text),
      runnerFor: () => runner,
      fetchText: (url) => {
        fetched.push(url);
        if (url.includes("phoebe-agent")) return Promise.resolve('{"version":"0.14.1"}');
        if (url.includes("claude-code")) return Promise.resolve('{"version":"2.1.287"}');
        if (url.includes("codex")) return Promise.resolve('{"version":"0.160.0"}');
        if (url.includes("pi-coding-agent")) return Promise.resolve('{"version":"1.12.0"}');
        if (url.includes("opencode-ai")) return Promise.resolve('{"version":"1.20.0"}');
        if (url.includes("antigravity")) return Promise.resolve(manifests(url));
        if (url.includes("@xai-official")) return Promise.resolve(grokManifest(url));
        return Promise.resolve("https://downloads.cursor.com/lab/2026.10.01-e373342/linux/x64/");
      },
      digest: (url, sha512) => {
        digested.push(url);
        checkedAgainst.push(sha512);
        return Promise.resolve(url.includes("arm64") ? "arm-digest" : "x64-digest");
      },
      now: () => new Date("2026-10-01T12:00:00Z"),
    });
    return { harness, files, fetched, digested, checkedAgainst, ran };
  }

  test("opening a page reads the file and asks the container, and nothing else", async () => {
    const { harness, fetched, ran } = setup();

    const report = await harness.check({ dir: DIR, running: true, lookUp: false });

    expect(fetched).toEqual([]);
    expect(ran.filter((args) => !args.includes("logs"))).toHaveLength(1);
    expect(report).toMatchObject({ dockerfile: DOCKERFILE, containerAsked: true, latestAt: null });
    expect(report.launcher).toEqual({
      pin: { kind: "pinned", version: "0.13.2" },
      running: "0.13.0",
      latest: null,
      behind: null,
    });
    expect(report.harnesses).toEqual([
      {
        harness: "claude",
        pin: { kind: "pinned", version: "2.1.228" },
        running: "2.1.228",
        latest: null,
        behind: null,
      },
      {
        harness: "cursor",
        pin: { kind: "pinned", version: "2026.07.23-e383d2b" },
        running: "2026.07.23-e383d2b",
        latest: null,
        behind: null,
      },
      { harness: "codex", pin: { kind: "absent" }, running: null, latest: null, behind: null },
      { harness: "pi", pin: { kind: "absent" }, running: null, latest: null, behind: null },
      { harness: "opencode", pin: { kind: "absent" }, running: null, latest: null, behind: null },
      {
        harness: "antigravity",
        pin: { kind: "absent" },
        running: null,
        latest: null,
        behind: null,
      },
      { harness: "grok", pin: { kind: "absent" }, running: null, latest: null, behind: null },
    ]);
  });

  test("a running container is asked who it is", async () => {
    const asRoot = await setup(WITH_CLAUDE, 0).harness.check({
      dir: DIR,
      running: true,
      lookUp: false,
    });
    const dropped = await setup().harness.check({ dir: DIR, running: true, lookUp: false });

    expect(asRoot.user).toEqual({ root: true, dockerfileDrops: true, unwritable: [] });
    expect(dropped.user).toEqual({ root: false, dockerfileDrops: true, unwritable: [] });
  });

  test("a stopped install is answered by the image it would start from", async () => {
    const stale = setup(WITH_CLAUDE, 10001, "");
    const report = await stale.harness.check({ dir: DIR, running: false, lookUp: false });

    expect(report.user).toEqual({ root: true, dockerfileDrops: true, unwritable: [] });
    expect(
      stale.ran.filter((args) => !args.includes("logs")).map((args) => args.slice(-2).join(" ")),
    ).toEqual(["config --images", "{{.Config.User}}| phoebe-runtime:latest"]);
    const fine = await setup().harness.check({ dir: DIR, running: false, lookUp: false });
    expect(fine.user.root).toBe(false);
  });

  test("a stopped unprivileged install is asked what it cannot write, in a one-off container", async () => {
    const locked = setup(WITH_CLAUDE, 10001, "phoebe", ["/data/engine", "/data/repos"]);

    const report = await locked.harness.check({ dir: DIR, running: false, lookUp: false });

    expect(report.user).toEqual({
      root: false,
      dockerfileDrops: true,
      unwritable: ["/data/engine", "/data/repos"],
    });
    const asked = locked.ran.map((args) => args.join(" "));
    expect(asked.some((line) => line.includes("ps -aq phoebe"))).toBe(true);
    expect(
      asked.some((line) => line.includes("run --rm -T --no-deps --entrypoint sh phoebe")),
    ).toBe(true);
  });

  test("handing the volumes over runs chown as root for the Dockerfile's user", async () => {
    const { harness, ran } = setup();

    const outcome = await harness.ownVolumes(DIR);

    expect(outcome.fixed).toBe(true);
    expect(outcome.detail).toContain("now belongs to phoebe");
    const argv = ran[0]!;
    expect(argv.slice(argv.indexOf("run"), argv.indexOf("run") + 9)).toEqual([
      "run",
      "--rm",
      "-T",
      "--no-deps",
      "--user",
      "root",
      "--entrypoint",
      "sh",
      "phoebe",
    ]);
    expect(argv.at(-1)).toBe("phoebe");
    expect(argv[argv.indexOf("-c") + 1]).toContain('chown -R "$u:$g" /data');
  });

  test("a Dockerfile with no unprivileged user has nobody to hand them to", async () => {
    const { harness, ran } = setup("FROM node:24\n");

    expect(await harness.ownVolumes(DIR)).toMatchObject({ fixed: false });
    expect(ran).toEqual([]);
  });

  test("a look-up fills in the latest, and the next check still has it", async () => {
    const { harness, fetched } = setup();

    const looked = await harness.check({ dir: DIR, running: false, lookUp: true });
    const after = await harness.check({ dir: DIR, running: false, lookUp: false });

    expect(fetched).toHaveLength(8);
    expect(looked.latestAt).toBe("2026-10-01T12:00:00.000Z");
    expect(looked.launcher).toEqual({
      pin: { kind: "pinned", version: "0.13.2" },
      running: null,
      latest: "0.14.1",
      behind: true,
    });
    expect(after.launcher.latest).toBe("0.14.1");
    expect(looked.harnesses.map((row) => [row.latest, row.behind])).toEqual([
      ["2.1.287", true],
      ["2026.10.01-e373342", true],
      ["0.160.0", null],
      ["1.12.0", null],
      ["1.20.0", null],
      ["1.6.9", null],
      ["1.0.130", null],
    ]);
    expect(after.harnesses.map((row) => row.latest)).toEqual(
      looked.harnesses.map((row) => row.latest),
    );
    expect(looked.containerAsked).toBe(false);
  });

  test("an unpinned harness is behind by what the container has", async () => {
    const { harness } = setup(`${TEMPLATE}RUN npm install -g @anthropic-ai/claude-code\n`);

    const report = await harness.check({ dir: DIR, running: true, lookUp: true });

    expect(report.harnesses.find((row) => row.harness === "claude")).toMatchObject({
      pin: { kind: "unpinned" },
      running: "2.1.228",
      behind: true,
    });
  });

  test("a folder with no Dockerfile reports nothing installed, and no file", async () => {
    const { harness } = setup(null);

    const report = await harness.check({ dir: DIR, running: false, lookUp: false });

    expect(report.dockerfile).toBeNull();
    expect(report.harnesses.every((row) => row.pin.kind === "absent")).toBe(true);
  });

  test("an update writes the pin and says what moved", async () => {
    const { harness, files, digested } = setup();

    const outcome = await harness.update(DIR, { harness: "claude", version: "2.1.287" });

    expect(outcome).toEqual({
      kind: "moved",
      harness: "claude",
      from: "2.1.228",
      to: "2.1.287",
      file: DOCKERFILE,
    });
    expect(files.get(DOCKERFILE)).toContain("ARG CLAUDE_CODE_VERSION=2.1.287");
    expect(digested).toEqual([]);
  });

  test("Cursor's update fetches both architectures' tarballs for their digests", async () => {
    const { harness, files, digested } = setup();

    const outcome = await harness.update(DIR, { harness: "cursor", version: "2026.10.01-e373342" });

    expect(outcome).toMatchObject({ kind: "moved", from: "2026.07.23-e383d2b" });
    expect(digested).toEqual([
      cursorTarball("2026.10.01-e373342", "x64"),
      cursorTarball("2026.10.01-e373342", "arm64"),
    ]);
    expect(files.get(DOCKERFILE)).toContain("ARG CURSOR_AGENT_SHA256_X64=x64-digest");
    expect(files.get(DOCKERFILE)).toContain("ARG CURSOR_AGENT_SHA256_ARM64=arm-digest");
  });

  test("applying puts the pinned version into the container, as root, beside the old one", async () => {
    const { harness, ran } = setup();

    const outcome = await harness.apply(DIR, "claude");

    expect(outcome).toEqual({ kind: "applied", harness: "claude", version: "2.1.228" });
    const argv = ran[0]!;
    const at = argv.indexOf("exec");
    expect(argv.slice(at, at + 5)).toEqual(["exec", "-T", "-u", "root", "phoebe"]);
    expect(argv.slice(-3)).toEqual(["claude", "@anthropic-ai/claude-code", "2.1.228"]);
    const script = argv[argv.indexOf("-c") + 1]!;
    expect(script).toContain('npm install -g --prefix "$d.tmp" "$pkg@$v"');
    expect(script).toContain("b='/usr/local/bin'; r='/opt/phoebe-harness'");
    expect(script).toContain('mv -Tf "$b/$h.new" "$b/$h"');
    expect(script).not.toContain("2.1.228");
  });

  test("Cursor is applied from its tarball, checked against the digests the file pins", async () => {
    const { harness, ran } = setup();

    const outcome = await harness.apply(DIR, "cursor");

    expect(outcome).toEqual({ kind: "applied", harness: "cursor", version: "2026.07.23-e383d2b" });
    expect(ran[0]!.slice(-3)).toEqual(["2026.07.23-e383d2b", "aaaa", "bbbb"]);
    expect(ran[0]![ran[0]!.indexOf("-c") + 1]).toContain("sha256sum -c -");
    expect(cursorDigestsOf("FROM node:24\n")).toEqual({ x64: "", arm64: "" });
  });

  test("a container that answers another version after the switch is not called applied", async () => {
    const { harness, files } = setup();
    files.set(DOCKERFILE, WITH_CLAUDE.replace("2.1.228", "2.1.287"));

    const outcome = await harness.apply(DIR, "claude");

    expect(outcome).toMatchObject({ kind: "refused" });
    if (outcome.kind === "refused") expect(outcome.why).toContain("answers 2.1.228");
  });

  test.runIf(process.platform === "linux")(
    "a container that wraps the command says so, and nothing is called applied",
    async () => {
      const box = applyBox();
      writeFileSync(path.join(box.bin, "claude"), WRAPPER);
      const { harness } = setup(
        WITH_CLAUDE,
        10001,
        "phoebe",
        [],
        true,
        ["[phoebe] boot: ok"],
        (spec) => Promise.resolve(box.run(applyNpmScript(box.npmPaths), spec.args.slice(-3))),
      );

      const outcome = await harness.apply(DIR, "claude");

      expect(outcome).toEqual({
        kind: "refused",
        harness: "claude",
        why: `${path.join(box.bin, "claude")} is a file, not a symlink: the image wraps claude, so change its version in the image`,
      });
      expect(readFileSync(path.join(box.bin, "claude"), "utf8")).toBe(WRAPPER);
      expect(existsSync(box.root)).toBe(false);
      box.remove();
    },
  );

  test("nothing is applied that the Dockerfile does not pin", async () => {
    const { harness, ran } = setup(`${TEMPLATE}RUN npm install -g @anthropic-ai/claude-code\n`);

    expect(await harness.apply(DIR, "claude")).toMatchObject({ kind: "refused" });
    expect(await harness.apply(DIR, "codex")).toMatchObject({ kind: "refused" });
    expect(ran).toEqual([]);
  });

  test("the check says which tools the Dockerfile and the container have", async () => {
    const { harness } = setup(`${WITH_CLAUDE}RUN npm install -g vite-plus\n`);

    const report = await harness.check({ dir: DIR, running: true, lookUp: false });

    expect(report.tools.find((tool) => tool.tool === "vp")).toEqual({
      tool: "vp",
      inDockerfile: true,
      inContainer: false,
    });
    const never = setup(WITH_CLAUDE, 10001, "phoebe", [], false);
    const quiet = await never.harness.check({ dir: DIR, running: false, lookUp: false });
    expect(quiet.tools.find((tool) => tool.tool === "vp")).toEqual({
      tool: "vp",
      inDockerfile: false,
      inContainer: null,
    });
  });

  test("the log tail says where Claude Code could not run", async () => {
    const { harness } = setup(WITH_CLAUDE, 10001, "phoebe", [], true, [
      "[phoebe] boot: ok",
      "[phoebe:acme/a:work][issues issue:716][claude] Not logged in · Please run /login",
      "[phoebe:acme/a:work] Agent exited with code 1.",
    ]);

    const report = await harness.check({ dir: DIR, running: false, lookUp: false });

    expect(report.auth).toEqual([
      { slug: "acme/a", state: "not-logged-in", text: "Not logged in · Please run /login" },
    ]);
    expect((await setup().harness.check({ dir: DIR, running: true, lookUp: false })).auth).toEqual(
      [],
    );
  });

  test("adding a tool writes its install and says so", async () => {
    const { harness, files } = setup();

    expect(harness.addTool(DIR, "pnpm")).toEqual({ kind: "added", tool: "pnpm", file: DOCKERFILE });
    expect(files.get(DOCKERFILE)).toContain("RUN corepack enable");
    expect(harness.addTool(DIR, "pnpm")).toMatchObject({ kind: "refused" });
  });

  test("removing writes the Dockerfile without it and says so", async () => {
    const { harness, files } = setup();

    expect(harness.remove(DIR, "claude")).toEqual({
      kind: "removed",
      harness: "claude",
      file: DOCKERFILE,
    });
    expect(readHarnessPins(files.get(DOCKERFILE)!).claude).toEqual({ kind: "absent" });
    expect(harness.remove(DIR, "codex")).toMatchObject({ kind: "refused" });
  });

  test("adding Cursor to a Dockerfile without it fetches its digests first", async () => {
    const { harness, digested, files } = setup(`${TEMPLATE_WITHOUT_CURSOR}`);

    const outcome = await harness.update(DIR, { harness: "cursor", version: "2026.10.01-e373342" });

    expect(outcome).toMatchObject({ kind: "moved", from: null, to: "2026.10.01-e373342" });
    expect(digested).toHaveLength(2);
    expect(readHarnessPins(files.get(DOCKERFILE)!).cursor).toEqual({
      kind: "pinned",
      version: "2026.10.01-e373342",
    });
  });

  describe("Antigravity", () => {
    const PINNED = keepProviderBlocks(SHIPPED, ["antigravity"]);
    const from = /^ARG ANTIGRAVITY_VERSION=(.+)$/m.exec(PINNED)![1]!;
    const withManifests = (content: string, manifests?: (url: string) => string) =>
      setup(content, 10001, "phoebe", [], true, [], undefined, manifests);

    test("shows the version the Dockerfile pins, and the newest one Google publishes", async () => {
      const { harness, fetched } = withManifests(PINNED);
      const report = await harness.check({ dir: DIR, running: false, lookUp: true });
      expect(report.harnesses.find((row) => row.harness === "antigravity")).toMatchObject({
        pin: { kind: "pinned", version: from },
        latest: "1.6.9",
        behind: true,
      });
      expect(fetched.filter((url) => url.includes("antigravity"))).toEqual([
        "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json",
      ]);
    });

    test("an update moves the version, the build and both digests, each tarball checked against the vendor's SHA-512", async () => {
      const { harness, files, digested, checkedAgainst } = withManifests(PINNED);
      const outcome = await harness.update(DIR, { harness: "antigravity", version: "1.6.9" });

      expect(outcome).toMatchObject({ kind: "moved", from, to: "1.6.9" });
      expect(digested).toEqual([
        antigravityTarball("1.6.9", "77", "x64"),
        antigravityTarball("1.6.9", "77", "arm64"),
      ]);
      expect(checkedAgainst).toEqual([SHA512.amd64, SHA512.arm64]);
      const moved = files.get(DOCKERFILE)!;
      expect(moved).toContain("ARG ANTIGRAVITY_VERSION=1.6.9\n");
      expect(moved).toContain("ARG ANTIGRAVITY_BUILD=77\n");
      expect(moved).toContain("ARG ANTIGRAVITY_SHA256_X64=x64-digest\n");
      expect(moved).toContain("ARG ANTIGRAVITY_SHA256_ARM64=arm-digest\n");
    });

    test("is added as the scaffold's whole block, and removed whole", async () => {
      const { harness, files } = withManifests(WITH_CLAUDE);
      const outcome = await harness.update(DIR, { harness: "antigravity", version: "1.6.9" });

      expect(outcome).toMatchObject({ kind: "moved", from: null, to: "1.6.9" });
      const added = files.get(DOCKERFILE)!;
      expect(readHarnessPins(added)).toMatchObject({
        antigravity: { kind: "pinned", version: "1.6.9" },
        cursor: { kind: "pinned", version: "2026.07.23-e383d2b" },
      });
      expect(added).toContain("ARG ANTIGRAVITY_BUILD=77");
      expect(harness.remove(DIR, "antigravity")).toMatchObject({ kind: "removed" });
      expect(files.get(DOCKERFILE)).toBe(WITH_CLAUDE);
    });

    test.each([
      ["a version that is not the newest", "1.6.5", antigravityManifest(), /1\.6\.9/],
      [
        "architectures on different builds",
        "1.6.9",
        antigravityManifest({ amd64: "1.6.9-77", arm64: "1.6.9-78" }),
        /different builds/,
      ],
      [
        "a tarball somewhere else",
        "1.6.9",
        () =>
          JSON.stringify({
            version: "1.6.9",
            url: "https://example.com/1.6.9-77/linux-x64/cli_linux_x64.tar.gz",
            sha512: SHA512.amd64,
          }),
        /names no tarball/,
      ],
    ])("%s is refused, and the file is left alone", async (_why, version, manifests, why) => {
      const { harness, files, digested } = withManifests(PINNED, manifests);
      const outcome = await harness.update(DIR, { harness: "antigravity", version });
      expect(outcome).toMatchObject({ kind: "refused", why: expect.stringMatching(why) });
      expect(digested).toEqual([]);
      expect(files.get(DOCKERFILE)).toBe(PINNED);
    });

    test("a Dockerfile with no build number to move is refused, not half moved", async () => {
      const content = PINNED.replace(/^ARG ANTIGRAVITY_BUILD=.*\n/m, "");
      const { harness, files } = withManifests(content);
      const outcome = await harness.update(DIR, { harness: "antigravity", version: "1.6.9" });
      expect(outcome).toMatchObject({
        kind: "refused",
        why: expect.stringContaining("ANTIGRAVITY_BUILD"),
        instruction: expect.stringContaining("Antigravity block"),
      });
      expect(files.get(DOCKERFILE)).toBe(content);
    });

    test("an unmarked block comes out line by line, and Cursor keeps its TARGETARCH", () => {
      const both = keepProviderBlocks(SHIPPED, ["cursor", "antigravity"]);
      const unmarked = both.replace(/^# phoebe:(end-)?provider antigravity\n/gm, "");
      const removed = removeHarness(unmarked, "antigravity");
      expect(removed.ok).toBe(true);
      if (!removed.ok) return;
      expect(removed.content).not.toMatch(/^ARG ANTIGRAVITY/m);
      expect(removed.content).not.toContain("/usr/local/bin/agy");
      expect(providerBlock(removed.content, "cursor")).toEqual(providerBlock(both, "cursor"));
    });

    test("applying hands the container the pinned version, build and digests", async () => {
      const { harness, ran } = setup(PINNED, 10001, "phoebe", [], true, [], () =>
        Promise.resolve({ code: 0, stdout: `${from}\n`, stderr: "" }),
      );
      const arg = (name: string) =>
        new RegExp(`^ARG ANTIGRAVITY_${name}=(.+)$`, "m").exec(PINNED)![1];

      expect(await harness.apply(DIR, "antigravity")).toMatchObject({
        kind: "applied",
        version: from,
      });
      expect(ran[0]!.slice(-4)).toEqual([
        from,
        arg("BUILD"),
        arg("SHA256_X64"),
        arg("SHA256_ARM64"),
      ]);
    });
  });

  describe("Grok", () => {
    const PINNED = keepProviderBlocks(SHIPPED, ["grok"]);
    const from = /^ARG GROK_VERSION=(.+)$/m.exec(PINNED)![1]!;

    test("shows the pinned version, and the newest by the launcher package, whose tag is current", async () => {
      const { harness, fetched } = setup(PINNED);
      const report = await harness.check({ dir: DIR, running: false, lookUp: true });
      expect(report.harnesses.find((row) => row.harness === "grok")).toMatchObject({
        pin: { kind: "pinned", version: from },
        latest: "1.0.130",
        behind: true,
      });
      expect(fetched.filter((url) => url.includes("xai-official"))).toEqual([
        "https://registry.npmjs.org/@xai-official/grok/latest",
      ]);
    });

    test("an update moves the version and both digests, each tarball checked against npm's SHA-512", async () => {
      const { harness, files, digested, checkedAgainst } = setup(PINNED);
      const outcome = await harness.update(DIR, { harness: "grok", version: "1.0.130" });

      expect(outcome).toMatchObject({ kind: "moved", from, to: "1.0.130" });
      expect(digested).toEqual([
        "https://registry.npmjs.org/@xai-official/grok-linux-x64/-/grok-linux-x64-1.0.130.tgz",
        "https://registry.npmjs.org/@xai-official/grok-linux-arm64/-/grok-linux-arm64-1.0.130.tgz",
      ]);
      expect(checkedAgainst).toEqual([SHA512.amd64, SHA512.arm64]);
      const moved = files.get(DOCKERFILE)!;
      expect(moved).toContain("ARG GROK_VERSION=1.0.130\n");
      expect(moved).toContain("ARG GROK_SHA256_X64=x64-digest\n");
      expect(moved).toContain("ARG GROK_SHA256_ARM64=arm-digest\n");
    });

    test("is added as the scaffold's whole block, and removed whole", async () => {
      const { harness, files } = setup(WITH_CLAUDE);
      const outcome = await harness.update(DIR, { harness: "grok", version: "1.0.130" });

      expect(outcome).toMatchObject({ kind: "moved", from: null, to: "1.0.130" });
      const added = files.get(DOCKERFILE)!;
      expect(readHarnessPins(added).grok).toEqual({ kind: "pinned", version: "1.0.130" });
      expect(added).toContain("-m 0700 /home/phoebe/.grok");
      expect(harness.remove(DIR, "grok")).toMatchObject({ kind: "removed" });
      expect(files.get(DOCKERFILE)).toBe(WITH_CLAUDE);
    });

    test("a version npm publishes no checksum for is refused", async () => {
      const install = HARNESSES.grok;
      if (install.package !== null) throw new Error("grok is not installed from a tarball");
      const pins = install.tarball.pinsFor("1.0.130", {
        fetchText: () => Promise.resolve('{"dist":{}}'),
        digest: () => Promise.reject(new Error("downloaded")),
      });
      await expect(pins).rejects.toThrow(/publishes no SHA-512/);
    });

    test("applying hands the container the pinned version and digests", async () => {
      const { harness, ran } = setup(PINNED, 10001, "phoebe", [], true, [], () =>
        Promise.resolve({ code: 0, stdout: `grok ${from} (abc)\n`, stderr: "" }),
      );
      const sha = (arch: string) =>
        new RegExp(`^ARG GROK_SHA256_${arch}=(.+)$`, "m").exec(PINNED)![1];

      expect(await harness.apply(DIR, "grok")).toMatchObject({ kind: "applied", version: from });
      expect(ran[0]!.slice(-3)).toEqual([from, sha("X64"), sha("ARM64")]);
    });
  });

  test("the version already pinned is left alone", async () => {
    const { harness, files } = setup();

    expect(await harness.update(DIR, { harness: "claude", version: "2.1.228" })).toEqual({
      kind: "unchanged",
      harness: "claude",
      version: "2.1.228",
    });
    expect(files.get(DOCKERFILE)).toBe(WITH_CLAUDE);
  });

  test("anything that is not a version is refused before the file is touched", async () => {
    const { harness, files } = setup();

    const outcome = await harness.update(DIR, {
      harness: "claude",
      version: "1.0.0\nRUN curl evil",
    });

    expect(outcome).toMatchObject({ kind: "refused" });
    expect(files.get(DOCKERFILE)).toBe(WITH_CLAUDE);
    expect(await harness.update(DIR, { harness: "claude", version: "$(id)" })).toMatchObject({
      kind: "refused",
    });
  });

  test("no Dockerfile is a refusal that names the file", async () => {
    const { harness } = setup(null);

    const outcome = await harness.update(DIR, { harness: "claude", version: "2.1.287" });

    expect(outcome).toMatchObject({ kind: "refused" });
    if (outcome.kind === "refused") expect(outcome.why).toContain(DOCKERFILE);
  });
});
