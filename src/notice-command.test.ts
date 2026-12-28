import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  const run = async (answer: number | Error, env: NodeJS.ProcessEnv = {}) => {
    let text = "";
    const { ok } = await runNoticeCli(["test"], {
      out: (chunk) => {
        text += chunk;
      },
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
  return { stateDir, requests, run };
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
