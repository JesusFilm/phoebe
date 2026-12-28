import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { parseNoticeArgs, runNoticeCli } from "./notice-command.ts";
import { signNotice } from "./notice.ts";
import { setSecret } from "./secret-store.ts";

const URL_VALUE = "https://hooks.example.test/in/url-path-token";

function tenant(opts: { block?: string; dotenv?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "phoebe-notice-command-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const dataBase = join(root, "data");
  const stateDir = join(dataBase, "acme", "widget", "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(root, "phoebe.config.ts"),
    `export default {
  repoSlug: "acme/widget",
  repoUrl: "https://github.com/acme/widget.git",
  installCommand: "true",
  checkCommand: "true",
  testCommand: "true",
  ${opts.block ?? "notice: {},"}
};
`,
  );
  if (opts.dotenv !== undefined) writeFileSync(join(root, ".env"), opts.dotenv);
  const requests: Array<{ url: string; headers: Headers; text: string }> = [];
  const warnings: string[] = [];
  const run = async (
    answer: number | Error,
    env: NodeJS.ProcessEnv = {},
    argv: readonly string[] = ["test"],
  ) => {
    let text = "";
    const { ok } = await runNoticeCli(argv, {
      out: (chunk) => {
        text += chunk;
      },
      warn: (message) => void warnings.push(message),
      processEnv: { PHOEBE_DATA_DIR: dataBase, ...env },
      cwd: root,
      fetchFn: async (url, init) => {
        requests.push({
          url: String(url),
          headers: new Headers(init!.headers),
          text: String(init!.body),
        });
        if (answer instanceof Error) throw answer;
        return new Response(null, { status: answer });
      },
    });
    return { ok, text };
  };
  return { root, stateDir, requests, warnings, run };
}

describe("phoebe notice test", () => {
  test("sends one signed sample and prints the status, never the URL or the secret", async () => {
    const { requests, run, stateDir } = tenant({ dotenv: `PHOEBE_NOTICE_URL=${URL_VALUE}\n` });
    setSecret({
      stateDir,
      key: "PHOEBE_NOTICE_SECRET",
      value: "signing-value",
    });
    const { ok, text } = await run(202);

    expect(ok).toBe(true);
    expect(requests).toHaveLength(1);
    const { url, headers, text: sent } = requests[0]!;
    expect(url).toBe(URL_VALUE);
    expect(JSON.parse(sent)).toMatchObject({
      v: 1,
      event: "paused",
      repo: "acme/widget",
      test: true,
      deliveryId: headers.get("x-phoebe-delivery"),
      question: { id: "test", allowFreeform: true },
    });
    expect(headers.get("x-phoebe-signature-256")).toBe(signNotice("signing-value", sent));
    expect(text).toContain("HTTP 202");
    expect(text).toContain("signed with PHOEBE_NOTICE_SECRET");
    expect(text).not.toContain("hooks.example.test");
    expect(text).not.toContain("signing-value");
  });

  test("makes one try, and fails on a status outside 2xx or a request that failed", async () => {
    const { requests, run } = tenant();
    const env = { PHOEBE_NOTICE_URL: URL_VALUE };
    const down = await run(503, env);
    expect(down).toMatchObject({ ok: false });
    expect(down.text).toContain("HTTP 503");
    expect(down.text).toContain("unsigned");
    expect(requests).toHaveLength(1);

    const failed = await run(new TypeError(`cannot reach ${URL_VALUE}`), env);
    expect(failed.ok).toBe(false);
    expect(failed.text).toContain("network error");
    expect(failed.text).not.toContain("url-path-token");
    expect(requests).toHaveLength(2);
  });

  test("reads the variables the block names", async () => {
    const { requests, run } = tenant({ block: `notice: { urlEnv: "ACME_HOOK" },` });
    await run(200, { ACME_HOOK: URL_VALUE, PHOEBE_NOTICE_URL: "https://elsewhere.example.test/" });
    expect(requests.map(({ url }) => url)).toEqual([URL_VALUE]);
  });

  test("refuses without a block, or without a URL it can send to", async () => {
    const env = { PHOEBE_NOTICE_URL: URL_VALUE };
    const without = tenant({ block: "" });
    await expect(without.run(200, env)).rejects.toThrow(/has no `notice` block/);
    const insecure = tenant();
    await expect(
      insecure.run(200, { PHOEBE_NOTICE_URL: "http://hooks.example.test/" }),
    ).rejects.toThrow("PHOEBE_NOTICE_URL is not an https URL for acme/widget");
    expect([...without.requests, ...insecure.requests]).toEqual([]);
  });

  test("a workspace tenant picked by its own config gets nothing from the process either", async () => {
    const nested = (rootConfig?: string) => {
      const made = tenant();
      const rootPath = join(made.root, "phoebe.config.ts");
      const child = join(made.root, "repos", "gadget");
      const config = join(child, "phoebe.config.ts");
      mkdirSync(child, { recursive: true });
      writeFileSync(
        config,
        readFileSync(rootPath, "utf8").replaceAll("acme/widget", "acme/gadget"),
      );
      if (rootConfig !== undefined) writeFileSync(rootPath, rootConfig);
      return { ...made, child, pick: ["test", "--config", config] };
    };
    const env = { PHOEBE_NOTICE_URL: URL_VALUE };

    const standalone = nested();
    expect((await standalone.run(200, env, standalone.pick)).ok).toBe(true);

    const member = nested(`export default { workspace: { depth: 2 } };\n`);
    for (const argv of [member.pick, ["test", "--tenant", "acme/gadget"]]) {
      await expect(member.run(200, env, argv)).rejects.toThrow("PHOEBE_NOTICE_URL is not set");
    }
    expect(member.requests).toEqual([]);
    writeFileSync(join(member.child, ".env"), `PHOEBE_NOTICE_URL=${URL_VALUE}\n`);
    expect((await member.run(200, {}, member.pick)).ok).toBe(true);
  });

  test.each(["declared by its path", "declared through a symlink"])(
    "a workspace tenant outside the root, %s, is found from the working directory",
    async (how) => {
      const external = tenant();
      const workspace = tenant();
      const entry = how === "declared by its path" ? external.root : "linked";
      if (entry === "linked") symlinkSync(external.root, join(workspace.root, entry), "dir");
      writeFileSync(
        join(workspace.root, "phoebe.config.ts"),
        `export default { workspace: { tenants: [${JSON.stringify(entry)}] } };\n`,
      );
      const pick = ["test", "--config", join(external.root, "phoebe.config.ts")];
      const env = { PHOEBE_NOTICE_URL: URL_VALUE };

      await expect(workspace.run(200, env, pick)).rejects.toThrow("PHOEBE_NOTICE_URL is not set");
      expect(workspace.requests).toEqual([]);
      expect((await external.run(200, env, pick)).ok).toBe(true);
    },
  );

  test("a broken workspace above a standalone config is warned about, not fatal", async () => {
    const outer = tenant();
    const inner = join(outer.root, "widget");
    mkdirSync(inner);
    const rootPath = join(outer.root, "phoebe.config.ts");
    writeFileSync(join(inner, "phoebe.config.ts"), readFileSync(rootPath, "utf8"));
    writeFileSync(rootPath, `export default { workspace: { depth: 0 } };\n`);
    const pick = ["test", "--config", join(inner, "phoebe.config.ts")];

    expect((await outer.run(200, { PHOEBE_NOTICE_URL: URL_VALUE }, pick)).ok).toBe(true);
    expect(outer.requests).toHaveLength(1);
    expect(outer.warnings).toEqual([
      expect.stringContaining(`could not read the workspace at ${outer.root}`),
    ]);
    await expect(outer.run(200, { PHOEBE_NOTICE_URL: URL_VALUE })).rejects.toThrow(/depth/);
  });

  test("the argv", () => {
    expect(parseNoticeArgs(["test", "--tenant", "acme/widget", "--config=x.ts"])).toEqual({
      help: false,
      tenant: "acme/widget",
      configPath: "x.ts",
    });
    expect(parseNoticeArgs(["--help"]).help).toBe(true);
    expect(() => parseNoticeArgs([])).toThrow(/needs a command/);
    expect(() => parseNoticeArgs(["send"])).toThrow(/Expected test/);
    expect(() => parseNoticeArgs(["test", "--url"])).toThrow(/Unknown flag/);
  });
});
