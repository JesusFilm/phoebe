import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { createLocalBackend } from "../../../src/local-backend.ts";
import { checkoutReader, type UnitDisk } from "./checkout.ts";
import { findDirs, hasFile } from "./common.ts";
import { pipRow } from "./python.ts";

const REQUIREMENTS = "requests==2.31.0\n";

function folders() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "phoebe-checkout-")));
  const [checkout, outside] = [join(root, "checkout"), join(root, "outside")];
  mkdirSync(checkout);
  mkdirSync(outside);
  writeFileSync(join(outside, "requirements.txt"), REQUIREMENTS);
  return { checkout, outside };
}

const openUnit = () =>
  createLocalBackend().openUnit({
    unit: { kind: "dependency-updates", id: "scan" },
    workspace: "readonly",
  });

describe("reading a checkout through the unit's execution", () => {
  test("a manifest that is missing, loops or leads out of the checkout reads as not there", async () => {
    const { checkout, outside } = folders();
    writeFileSync(join(checkout, "real.txt"), REQUIREMENTS);
    symlinkSync(join(outside, "requirements.txt"), join(checkout, "out.txt"));
    symlinkSync("loop.txt", join(checkout, "loop.txt"));
    const reader = checkoutReader(await openUnit());
    expect(await reader.read(checkout, "real.txt")).toBe(REQUIREMENTS);
    for (const path of ["missing.txt", "out.txt", "loop.txt"]) {
      expect(await reader.read(checkout, path)).toBeNull();
    }
  });

  test("the search follows no link, so one back to the root does not trap it", async () => {
    const { checkout, outside } = folders();
    mkdirSync(join(checkout, "app"));
    writeFileSync(join(checkout, "app", "requirements.txt"), REQUIREMENTS);
    symlinkSync("..", join(checkout, "app", "up"));
    symlinkSync(outside, join(checkout, "linked"));
    const reader = checkoutReader(await openUnit());
    const found = await findDirs(reader, checkout, (dir) => hasFile(dir, "requirements.txt"));
    expect(found.map(({ path }) => path)).toEqual(["app"]);
  });

  test("a unit that is over fails the row, rather than looking like a checkout with no projects", async () => {
    const { checkout } = folders();
    const execution = await openUnit();
    await execution.close();
    const row = pipRow({
      run: async () => ({ ok: true, code: 0, stdout: "" }),
      log: () => {},
      disk: execution,
    });
    await expect(row.detect(checkout)).rejects.toThrow("is over");
  });

  test("pip-audit's requirements file is the unit's own and is removed afterwards", async () => {
    const { checkout } = folders();
    writeFileSync(join(checkout, "requirements.txt"), REQUIREMENTS);
    const execution = await openUnit();
    const opened: string[] = [];
    const disk: UnitDisk = {
      files: execution.files,
      openFolder: async (folder) => {
        const dir = await execution.openFolder(folder);
        if ("temporary" in folder) opened.push(dir);
        return dir;
      },
    };
    const audited: string[] = [];
    const row = pipRow({
      run: async (_command, args) => {
        audited.push(String(await execution.files.read(args.at(-1)!)));
        return { ok: true, code: 0, stdout: '{"dependencies":[]}' };
      },
      log: () => {},
      disk,
    });
    const [manifest] = await row.detect(checkout);
    expect(await row.audit!(manifest!)).toEqual({ ok: true, value: [] });
    expect(audited).toEqual([REQUIREMENTS]);
    expect(opened).toHaveLength(1);
    expect(await execution.files.list(opened[0]!)).toEqual([]);
  });
});
