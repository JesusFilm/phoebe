import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { packSession, unpackSession } from "./container-session.ts";
import { createLocalBackend } from "./local-backend.ts";

const PLACE = { unit: { kind: "issues", id: "issue:7" }, workspace: "scratch" } as const;

async function setUp() {
  const root = mkdtempSync(join(tmpdir(), "phoebe-container-session-"));
  const unit = await createLocalBackend().openUnit(PLACE);
  onTestFinished(async () => {
    await unit.close();
    rmSync(root, { recursive: true, force: true });
  });
  const execution = { ...unit, env: { PATH: process.env["PATH"]! } };
  const [from, to] = [join(root, "from"), join(root, "to")];
  mkdirSync(join(from, "projects", "p"), { recursive: true });
  await execution.openFolder({ dir: from });
  return { execution, from, to };
}

describe("a session folder in a tenant's own container", () => {
  test("comes back as it was, bytes that are not text included", async () => {
    const { execution, from, to } = await setUp();
    const bytes = Buffer.from([0, 255, 254, 10, 128]);
    writeFileSync(join(from, "opencode.db"), bytes);
    writeFileSync(join(from, "projects", "p", "sess-1.jsonl"), "{}\n");
    await unpackSession(execution, to, await packSession(execution, from));
    expect(readFileSync(join(to, "opencode.db"))).toEqual(bytes);
    expect(readFileSync(join(to, "projects", "p", "sess-1.jsonl"), "utf8")).toBe("{}\n");
    expect(readdirSync(to).sort()).toEqual(["opencode.db", "projects"]);
  });

  test("one that is too large is not read to its end", async () => {
    const { execution, from } = await setUp();
    writeFileSync(join(from, "large"), Buffer.alloc(1024 * 1024));
    await expect(packSession(execution, from, 100_000)).rejects.toThrow("more than 100000 bytes");
  });

  test("a damaged one leaves an empty folder for the fresh run", async () => {
    const { execution, from, to } = await setUp();
    writeFileSync(join(from, "a"), "a".repeat(50_000));
    const packed = await packSession(execution, from);
    await expect(unpackSession(execution, to, packed.subarray(0, 20_000))).rejects.toThrow();
    expect(readdirSync(to)).toEqual([]);
  });
});
