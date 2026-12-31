import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { PROVIDER_NAMES, type ProviderName } from "./config-schema.ts";
import { AGENT_PROVIDERS } from "./contracts/agent-providers.ts";
import { MINT_DROP_DIR } from "../bootstrap/mint-drop.ts";
import { providerBlock } from "./provider-install.ts";

const repoRoot = join(import.meta.dirname, "..");

const SCAFFOLD_DOCKERFILE = "templates/container/Dockerfile";
const DOGFOOD_DOCKERFILE = ".phoebe/container/Dockerfile";

const DOCKERFILES = {
  "templates/container/Dockerfile (shipped scaffold)": SCAFFOLD_DOCKERFILE,
  ".phoebe/container/Dockerfile (dogfood)": DOGFOOD_DOCKERFILE,
} as const;

const DATA_DIRS = ["/data/repos", "/data/engine"] as const;

function read(relPath: string): string {
  return readFileSync(join(repoRoot, relPath), "utf8");
}

function instructionsOnly(source: string): string {
  return source
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
}

function instructionIndex(source: string, pattern: RegExp | string): number {
  return instructionsOnly(source)
    .split("\n")
    .findIndex((line) =>
      typeof pattern === "string" ? line.includes(pattern) : pattern.test(line),
    );
}

function providerInstructions(source: string, provider: ProviderName): string {
  return instructionsOnly((providerBlock(source, provider) ?? []).join("\n")).trim();
}

const VERSION_ARG: Record<ProviderName, string> = {
  claude: "CLAUDE_CODE_VERSION",
  cursor: "CURSOR_AGENT_VERSION",
  codex: "CODEX_VERSION",
  pi: "PI_CODING_AGENT_VERSION",
  opencode: "OPENCODE_VERSION",
  antigravity: "ANTIGRAVITY_VERSION",
  grok: "GROK_VERSION",
};

describe.each(Object.entries(DOCKERFILES))("%s", (_label, relPath) => {
  test("drops out of root into a dedicated unprivileged user", () => {
    const instructions = instructionsOnly(read(relPath));
    expect(instructions).toMatch(/^RUN useradd .*\bphoebe\b/m);
    expect(instructions).toMatch(/^USER phoebe$/m);
  });

  test("creates and chowns the /data mount points before dropping privileges", () => {
    const dockerfile = read(relPath);
    const mkdirLine = instructionsOnly(dockerfile)
      .split("\n")
      .find((line) => line.includes("mkdir -p /data"));
    expect(mkdirLine).toBeDefined();
    for (const dir of DATA_DIRS) {
      expect(mkdirLine).toContain(dir);
    }
    const chownIndex = instructionIndex(dockerfile, /chown -R phoebe:phoebe \/data/);
    const userIndex = instructionIndex(dockerfile, /^USER phoebe$/);
    expect(chownIndex).toBeGreaterThan(-1);
    expect(userIndex).toBeGreaterThan(chownIndex);
  });

  test("never pipes a vendor installer into a shell", () => {
    expect(instructionsOnly(read(relPath))).not.toMatch(/curl[^\n]*\|\s*(bash|sh)\b/);
  });

  test("installs Claude Code from a pinned version, on PATH as `claude`", () => {
    const block = providerInstructions(read(relPath), "claude");
    expect(block).toMatch(/^ARG CLAUDE_CODE_VERSION=\d+\.\d+\.\d+$/m);
    expect(block).toContain(
      'RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"',
    );
  });

  test("ships Claude Code's native binary 0711, and the build fails if it is not found (#1129)", () => {
    const block = providerInstructions(read(relPath), "claude");
    expect(block).toContain('claude_bin="$(npm root -g)/@anthropic-ai/claude-code/bin/claude.exe"');
    expect(block).toContain('test -f "$claude_bin"');
    expect(block).toContain('chmod 0711 "$claude_bin"');
  });

  test("makes the system node non-dumpable (supervisor + engine children, #196)", () => {
    const instructions = instructionsOnly(read(relPath));
    expect(instructions).toMatch(/RUN chmod 0711 "\$\(command -v node\)"/);
  });
});

describe("templates/container/Dockerfile carries a pinned block per provider (#869)", () => {
  const template = read(SCAFFOLD_DOCKERFILE);

  test.each(PROVIDER_NAMES)("%s: one marked block, its version pinned", (provider) => {
    const block = providerInstructions(template, provider);
    expect(block).not.toBe("");
    expect(block).toMatch(new RegExp(`^ARG ${VERSION_ARG[provider]}=[0-9][0-9A-Za-z.-]*$`, "m"));
    expect(block).toContain(`\${${VERSION_ARG[provider]}}`);
  });

  test("the blocks sit before the privilege drop, where npm and /usr/local are root's", () => {
    const userIndex = instructionIndex(template, /^USER phoebe$/);
    for (const provider of PROVIDER_NAMES) {
      const argIndex = instructionIndex(template, new RegExp(`^ARG ${VERSION_ARG[provider]}=`));
      expect(argIndex, provider).toBeGreaterThan(-1);
      expect(argIndex, provider).toBeLessThan(userIndex);
    }
  });

  describe("cursor", () => {
    const block = providerInstructions(template, "cursor");

    test("installs from a checksum-verified artifact", () => {
      expect(block).toContain("sha256sum -c");
    });

    test("pins a checksum for every architecture it will build for", () => {
      const run = block.slice(block.indexOf("RUN set -eux;"));
      for (const arch of ["X64", "ARM64"]) {
        expect(block).toMatch(new RegExp(`^ARG CURSOR_AGENT_SHA256_${arch}=[0-9a-f]{64}$`, "m"));
        expect(run).toContain(`CURSOR_AGENT_SHA256_${arch}`);
      }
    });

    test("ships the vendored node 0711 (unreadable exec → non-dumpable, #61)", () => {
      expect(block).toMatch(/chmod 0711 \/opt\/cursor-agent\/node/);
      expect(block).not.toMatch(/chmod 0711 \/opt\/cursor-agent\/cursor-agent/);
    });

    test("puts the CLI on PATH as `agent`", () => {
      expect(block).toMatch(/ln -s \S+ \/usr\/local\/bin\/agent\b/);
    });
  });

  test("codex: its native binary ships 0711, and the build fails if it is not found (#61)", () => {
    const block = providerInstructions(template, "codex");
    expect(block).toContain('npm install -g "@openai/codex@${CODEX_VERSION}"');
    expect(block).toContain('test -n "$codex_bin"');
    expect(block).toContain("chmod 0711 $codex_bin");
  });

  test("opencode: auto-update is off, its native binary ships 0711, and the build fails if it is not found", () => {
    const block = providerInstructions(template, "opencode");
    expect(block).toMatch(/^ENV OPENCODE_DISABLE_AUTOUPDATE=1$/m);
    expect(block).toContain('"opencode-ai@${OPENCODE_VERSION}"');
    expect(block).toContain('opencode_bin="$(npm root -g)/opencode-ai/bin/opencode.exe"');
    expect(block).toContain('test -f "$opencode_bin"');
    expect(block).toContain('"$opencode_bin" --version');
    expect(block).toContain('chmod 0711 "$opencode_bin"');
  });

  describe("antigravity", () => {
    const block = providerInstructions(template, "antigravity");

    test("pins a version, a build and a checksum per architecture, and checks the tarball", () => {
      expect(block).toMatch(/^ARG ANTIGRAVITY_BUILD=\d+$/m);
      const run = block.slice(block.indexOf("RUN set -eux;"));
      for (const arch of ["X64", "ARM64"]) {
        expect(block).toMatch(new RegExp(`^ARG ANTIGRAVITY_SHA256_${arch}=[0-9a-f]{64}$`, "m"));
        expect(run).toContain(`ANTIGRAVITY_SHA256_${arch}`);
      }
      expect(run).toContain("antigravity-cli/${ANTIGRAVITY_VERSION}-${ANTIGRAVITY_BUILD}/");
      expect(run.indexOf("sha256sum -c")).toBeGreaterThan(-1);
      expect(run.indexOf("sha256sum -c")).toBeLessThan(run.indexOf("tar -xzf"));
    });

    test("self-update is off, and the binary ships 0711 on PATH as `agy` once it has run", () => {
      expect(block).toMatch(/^ENV AGY_CLI_DISABLE_AUTO_UPDATE=true$/m);
      expect(block).toContain("test -f /opt/antigravity-cli/antigravity;");
      expect(block).toContain("/opt/antigravity-cli/antigravity --version;");
      expect(block).toContain("chmod 0711 /opt/antigravity-cli/antigravity;");
      expect(block).toContain("ln -s /opt/antigravity-cli/antigravity /usr/local/bin/agy");
    });

    test("another architecture fails the build with a message that names it", () => {
      const script = block.slice(block.indexOf("RUN ") + "RUN ".length).replaceAll("\\\n", "");
      const built = spawnSync("sh", ["-c", script], {
        encoding: "utf8",
        env: { PATH: process.env["PATH"], TARGETARCH: "riscv64" },
      });
      expect(built.status).toBe(1);
      expect(built.stderr).toContain("Antigravity publishes no build for riscv64");
    });
  });

  describe("grok", () => {
    const block = providerInstructions(template, "grok");
    const run = block.slice(block.indexOf("RUN set -eux;"));

    test("pins a checksum per architecture, and checks the tarball before unpacking it", () => {
      for (const arch of ["X64", "ARM64"]) {
        expect(block).toMatch(new RegExp(`^ARG GROK_SHA256_${arch}=[0-9a-f]{64}$`, "m"));
        expect(run).toContain(`\${GROK_SHA256_${arch}}`);
      }
      expect(run.indexOf("sha256sum -c")).toBeGreaterThan(-1);
      expect(run.indexOf("sha256sum -c")).toBeLessThan(run.indexOf("tar --strip"));
    });

    test("installs the platform package, not the launcher that can run a copy from GROK_HOME", () => {
      expect(run).toContain("registry.npmjs.org/@xai-official/grok-linux-${grok_arch}/-/");
      expect(run).not.toMatch(/npm (install|i)\b|@xai-official\/grok(?!-linux)/);
    });

    test("self-update is off, and the binary ships 0711 on PATH as `grok`", () => {
      expect(block).toMatch(/^ENV GROK_DISABLE_AUTOUPDATER=1$/m);
      expect(run).toContain("/opt/grok-cli/grok --version;");
      expect(run).toContain("chmod 0711 /opt/grok-cli/grok;");
      expect(run).toContain("ln -s /opt/grok-cli/grok /usr/local/bin/grok;");
    });

    test("the folder a volume holds the sign-in on is phoebe's alone", () => {
      expect(run).toContain("install -d -o phoebe -g phoebe -m 0700 /home/phoebe/.grok");
    });

    test("another architecture fails the build with a message that names it", () => {
      const built = spawnSync("sh", ["-c", run.slice("RUN ".length).replaceAll("\\\n", "")], {
        encoding: "utf8",
        env: { PATH: process.env["PATH"], TARGETARCH: "riscv64" },
      });
      expect(built.status).toBe(1);
      expect(built.stderr).toContain("Grok publishes no build for riscv64");
    });
  });
});

describe("pi in the scaffold (#1251)", () => {
  const template = read(SCAFFOLD_DOCKERFILE);
  const block = providerInstructions(template, "pi");

  test("installs the pinned npm package and fails the build if it stops being a node script", () => {
    expect(block).toContain(
      'npm install -g "@earendil-works/pi-coding-agent@${PI_CODING_AGENT_VERSION}"',
    );
    expect(block).toContain("grep -qx '#!/usr/bin/env node'");
  });

  test("the node that runs it is made execute-only after the block (#61)", () => {
    expect(instructionIndex(template, /^RUN chmod 0711 "\$\(command -v node\)"/)).toBeGreaterThan(
      instructionIndex(template, /^ARG PI_CODING_AGENT_VERSION=/),
    );
  });
});

describe(".phoebe/container/Dockerfile installs Claude Code alone (#869)", () => {
  test("no Cursor and no Codex: this repo runs claude", () => {
    const dogfood = read(DOGFOOD_DOCKERFILE);
    const instructions = instructionsOnly(dogfood);
    expect(instructions).not.toMatch(
      /CURSOR_AGENT|downloads\.cursor\.com|\/usr\/local\/bin\/agent/,
    );
    expect(instructions).not.toMatch(/CODEX_VERSION|@openai\/codex/);
    expect(providerBlock(dogfood, "cursor")).toBeNull();
    expect(providerBlock(dogfood, "codex")).toBeNull();
  });
});

describe(".phoebe/container/Dockerfile keeps the pnpm a unit runs out of its reach (#780)", () => {
  const dockerfile = read(DOGFOOD_DOCKERFILE);
  const instructions = instructionsOnly(dockerfile);
  const pnpmVersionArg = /^ARG PNPM_VERSION=(\S+)$/m;

  test("COREPACK_HOME is /opt/corepack, and nothing chowns it to phoebe", () => {
    expect(instructions).toMatch(/^ENV COREPACK_HOME=\/opt\/corepack\b/m);
    expect(instructions).not.toMatch(/chown[^\n]*\/opt\/corepack/);
    expect(instructions).toContain("chmod -R go-w /opt/corepack");
  });

  test("prepares the pinned pnpm and its native binary as root, before USER phoebe", () => {
    const userIndex = instructionIndex(dockerfile, /^USER phoebe$/);
    for (const step of [
      /corepack install -g "pnpm@\$\{PNPM_VERSION\}"/,
      /corepack "pnpm@\$\{PNPM_VERSION\}" --version/,
      /test -x "\/opt\/corepack\/v1\/pnpm\/\$\{PNPM_VERSION\}\/pnpm-native"/,
    ]) {
      const index = instructionIndex(dockerfile, step);
      expect(index, String(step)).toBeGreaterThan(-1);
      expect(index, String(step)).toBeLessThan(userIndex);
    }
  });

  test("bakes the pnpm version package.json's packageManager pins", () => {
    const pkg = JSON.parse(read("package.json")) as { packageManager?: string };
    const pinned = /^pnpm@([^+]+)/.exec(pkg.packageManager ?? "")?.[1];
    expect(pinned).toBeDefined();
    expect(pnpmVersionArg.exec(instructions)?.[1]).toBe(pinned);
  });

  test("Renovate bumps the baked pnpm in the same PR as packageManager", () => {
    const renovate = JSON.parse(read("renovate.json")) as {
      customManagers?: { managerFilePatterns?: string[]; matchStrings?: string[] }[];
      packageRules?: { matchPackageNames?: string[]; groupName?: string }[];
    };
    const manager = renovate.customManagers?.find((m) =>
      m.managerFilePatterns?.some((p) => p.includes(".phoebe/container/Dockerfile")),
    );
    expect(manager).toBeDefined();
    const pattern = new RegExp(manager?.matchStrings?.[0] ?? "^$", "m");
    expect(pattern.exec(instructions)?.groups?.["currentValue"]).toBe(
      pnpmVersionArg.exec(instructions)?.[1],
    );
    const group = renovate.packageRules?.find((r) => r.matchPackageNames?.includes("pnpm"));
    expect(group?.groupName).toBeDefined();
  });
});

describe("a tenant's own image gets the CLIs from where the scaffold installs them", () => {
  const layer = read("src/runner/image/Dockerfile");
  const template = read(SCAFFOLD_DOCKERFILE);

  test.each(AGENT_PROVIDERS)("$name", ({ name: provider, command }) => {
    const launcher = read(`src/runner/image/bin/${command}`);
    const folder = /\/opt\/phoebe\/cli\/[a-z]+\//.exec(launcher)?.[0];
    const copy = layer.split("\n").find((line) => line.endsWith(` ${folder}`));
    const source = copy?.split(" ").at(-2)?.replaceAll(/[[\]]/g, "");
    const npmPackage = source?.split("/usr/local/lib/node_modules/")[1];
    expect(providerInstructions(template, provider)).toContain(
      npmPackage === undefined ? `${source}/` : `"${npmPackage}@`,
    );
  });

  test("and skips a CLI that is not there, since the first folder that may be missing is a pattern", () => {
    const sources = [...layer.matchAll(/--from=orchestrator (\S+)/g)].map(([, source]) => source!);
    expect(sources).toHaveLength(PROVIDER_NAMES.length);
    for (const source of sources) {
      expect(source).toMatch(/^(?:\/opt|\/usr\/local\/lib\/node_modules)\/[^/]*\[.\]/);
    }
  });

  test("with no step that needs a tool from the tenant's image", () => {
    const tenantStage = layer.slice(layer.indexOf("FROM tenant\n"));
    expect(tenantStage).toMatch(/^FROM tenant$/m);
    expect(tenantStage).not.toMatch(/^RUN /m);
  });

  test("with the libatomic Node 26 links against, which a plain base image lacks", () => {
    expect(layer).toContain("libatomic.so.1 /opt/phoebe/node/lib/");
    expect(layer).toContain("patchelf --set-rpath '$ORIGIN/../lib' /opt/phoebe/node/bin/node");
    expect(layer).toContain("COPY --link --from=node /opt/phoebe/node/ /opt/phoebe/node/");
  });
});

describe("the two Dockerfiles stay in step", () => {
  test("byte-identical Claude Code block", () => {
    const scaffold = providerInstructions(read(SCAFFOLD_DOCKERFILE), "claude");
    const dogfood = providerInstructions(read(DOGFOOD_DOCKERFILE), "claude");
    expect(scaffold).not.toBe("");
    expect(dogfood).toBe(scaffold);
  });

  test("identical Renovate pin and install", () => {
    const renovateLines = (source: string) =>
      instructionsOnly(source)
        .split("\n")
        .filter((line) => /renovate/i.test(line));
    const scaffold = renovateLines(read(SCAFFOLD_DOCKERFILE));
    expect(scaffold.length).toBeGreaterThan(0);
    expect(renovateLines(read(DOGFOOD_DOCKERFILE))).toEqual(scaffold);
  });

  test("identical mint-drop directory, at the path the bootstrapper reads", () => {
    const mkdir = `mkdir -p ${MINT_DROP_DIR}`;
    const mintLine = (source: string) =>
      instructionsOnly(source)
        .split("\n")
        .find((line) => line.includes(mkdir));
    const scaffold = mintLine(read(SCAFFOLD_DOCKERFILE));
    expect(scaffold).toBeDefined();
    expect(scaffold).toContain(`chown root:root ${MINT_DROP_DIR}`);
    expect(scaffold).toContain(`chmod 0755 ${MINT_DROP_DIR}`);
    expect(mintLine(read(DOGFOOD_DOCKERFILE))).toBe(scaffold);
    for (const relPath of Object.values(DOCKERFILES)) {
      const dockerfile = read(relPath);
      expect(instructionIndex(dockerfile, mkdir)).toBeLessThan(
        instructionIndex(dockerfile, /^USER phoebe$/),
      );
    }
  });

  test("identical privilege-drop instructions", () => {
    const dropInstructions = (source: string) =>
      instructionsOnly(source)
        .split("\n")
        .filter((line) => /^(USER |ENV HOME=|RUN useradd)/.test(line));
    expect(dropInstructions(read(DOGFOOD_DOCKERFILE))).toEqual(
      dropInstructions(read(SCAFFOLD_DOCKERFILE)),
    );
  });
});
