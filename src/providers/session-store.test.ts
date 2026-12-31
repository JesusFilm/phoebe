import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { buildAgentEnv } from "../agent-env.ts";
import { CONFIG_DEFAULTS } from "../config-schema.ts";
import { localExecution } from "../local-backend.ts";
import {
  claudeSessionProject,
  claudeSessionStore,
  codexSessionStore,
  grokSessionStore,
  opencodeSessionStore,
} from "./session-store.ts";

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "phoebe-session-store-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

describe("claudeSessionStore", () => {
  test("keeps the config dir in HOME and links only this session dir's transcripts onto the data volume", async () => {
    const root = scratch();
    const home = join(root, "home");
    const dir = join(root, "data", "sessions", "claude");
    const login = join(home, ".claude", ".credentials.json");
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(login, "old");

    const env = await claudeSessionStore(dir, { HOME: home }, localExecution());

    const project = claudeSessionProject(dir);
    expect(env).toEqual({ CLAUDE_CODE_PROJECT_DIR_NAME: project });
    const transcripts = join(dir, "projects", project);
    expect(readlinkSync(join(home, ".claude", "projects", project))).toBe(transcripts);

    writeFileSync(`${login}.tmp`, "refreshed");
    renameSync(`${login}.tmp`, login);
    expect(readFileSync(login, "utf8")).toBe("refreshed");
    writeFileSync(join(home, ".claude", "projects", project, "sess-1.jsonl"), "{}");
    expect(readFileSync(join(transcripts, "sess-1.jsonl"), "utf8")).toBe("{}");
  });

  test("gives each session dir its own project, so pipelines sharing a HOME keep separate transcripts", () => {
    const root = scratch();
    expect(claudeSessionProject(join(root, "a"))).not.toBe(claudeSessionProject(join(root, "b")));
    expect(claudeSessionProject(join(root, "a"))).toBe(claudeSessionProject(join(root, "a")));
  });

  test("files transcripts under the same project at another path when it is given a name", async () => {
    const root = scratch();
    const projects = [];
    for (const dir of [join(root, "a"), join(root, "b")]) {
      const env = await claudeSessionStore(dir, { HOME: root }, localExecution(), "a unit");
      projects.push(env["CLAUDE_CODE_PROJECT_DIR_NAME"]);
    }
    expect(projects).toEqual([claudeSessionProject("a unit"), claudeSessionProject("a unit")]);
  });

  test("links under a config dir the run already names", async () => {
    const root = scratch();
    const config = join(root, "config");
    const dir = join(root, "sessions");

    await claudeSessionStore(
      dir,
      { HOME: join(root, "home"), CLAUDE_CONFIG_DIR: config },
      localExecution(),
    );

    const project = claudeSessionProject(dir);
    expect(readlinkSync(join(config, "projects", project))).toBe(join(dir, "projects", project));
  });

  test("is idempotent and repoints a link left at another path", async () => {
    const root = scratch();
    const home = join(root, "home");
    const dir = join(root, "sessions");
    const project = claudeSessionProject(dir);
    const link = join(home, ".claude", "projects", project);
    mkdirSync(join(home, ".claude", "projects"), { recursive: true });
    symlinkSync(join(root, "elsewhere"), link);

    await claudeSessionStore(dir, { HOME: home }, localExecution());
    await claudeSessionStore(dir, { HOME: home }, localExecution());

    expect(readlinkSync(link)).toBe(join(dir, "projects", project));
  });

  test("refuses to replace a real folder where the link goes", async () => {
    const root = scratch();
    const home = join(root, "home");
    const dir = join(root, "sessions");
    mkdirSync(join(home, ".claude", "projects", claudeSessionProject(dir)), { recursive: true });

    await expect(claudeSessionStore(dir, { HOME: home }, localExecution())).rejects.toThrow(
      /is not a link/,
    );
  });

  test("moves the whole config dir onto the data volume when the run has no HOME", async () => {
    const dir = join(scratch(), "sessions");

    expect(await claudeSessionStore(dir, {}, localExecution())).toEqual({
      CLAUDE_CONFIG_DIR: dir,
      CLAUDE_CODE_PROJECT_DIR_NAME: claudeSessionProject(dir),
    });
  });
});

describe("codexSessionStore", () => {
  test("moves CODEX_HOME onto the data volume and links the login from HOME", async () => {
    const root = scratch();
    const home = join(root, "home");
    const dir = join(root, "sessions");
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "auth.json"), "{}");

    expect(await codexSessionStore(dir, { HOME: home }, localExecution())).toEqual({
      CODEX_HOME: dir,
    });
    expect(readlinkSync(join(dir, "auth.json"))).toBe(join(home, ".codex", "auth.json"));
  });
});

describe("opencodeSessionStore", () => {
  test("puts the session file in the engine's folder and moves no other tool's data", async () => {
    const root = scratch();
    const dir = join(root, "sessions", "opencode");
    const envFor = (provider: "claude" | "opencode") =>
      buildAgentEnv({
        parentEnv: { HOME: join(root, "home"), PATH: "/usr/bin", ANTHROPIC_API_KEY: "k" },
        provider,
        providerEnv: CONFIG_DEFAULTS.providerEnv,
      });
    const base = envFor("opencode");

    const added = await opencodeSessionStore(dir, base, localExecution());

    expect(added).toEqual({ OPENCODE_DB: join(dir, "opencode.db") });
    expect(statSync(dir).isDirectory()).toBe(true);
    const { OPENCODE_DB: _db, ...rest } = { ...base, ...added };
    expect(rest).toEqual(envFor("claude"));
    expect(rest).not.toHaveProperty("XDG_DATA_HOME");
  });
});

describe("grokSessionStore", () => {
  test("keeps sessions in the engine's folder and names the one login file under HOME", async () => {
    const root = scratch();
    const home = join(root, "home");
    const dir = join(root, "sessions", "grok");
    const login = join(home, ".grok", "auth.json");
    mkdirSync(join(home, ".grok"), { recursive: true });
    writeFileSync(login, "{}");

    expect(await grokSessionStore(dir, { HOME: home }, localExecution())).toEqual({
      GROK_HOME: dir,
      GROK_AUTH_PATH: login,
    });
    expect(readdirSync(dir)).toEqual([]);
    expect(lstatSync(login).isFile()).toBe(true);
  });

  test("names the path before anyone has signed in, so a later sign-in is found", async () => {
    const root = scratch();
    const home = join(root, "home");
    expect(
      (await grokSessionStore(join(root, "sessions"), { HOME: home }, localExecution()))[
        "GROK_AUTH_PATH"
      ],
    ).toBe(join(home, ".grok", "auth.json"));
  });
});
