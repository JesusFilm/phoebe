import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { asPrNumber } from "./branded.ts";
import { blockerRef, mergeOrderPlan } from "./merge-order.ts";

describe("mergeOrderPlan", () => {
  test("fetches every blocker head and the base in one call, then merges them in order", () => {
    const plan = mergeOrderPlan([asPrNumber(10), asPrNumber(11)], "main");
    expect(plan.fetchArgs).toEqual([
      "fetch",
      "origin",
      "+refs/pull/10/head:refs/phoebe/blockers/10",
      "+refs/pull/11/head:refs/phoebe/blockers/11",
      "+refs/heads/main:refs/remotes/origin/main",
    ]);
    expect(plan.mergeTargets).toEqual([
      "refs/phoebe/blockers/10",
      "refs/phoebe/blockers/11",
      "origin/main",
    ]);
  });

  test("with no blockers merges only the base", () => {
    const plan = mergeOrderPlan([], "feature/x");
    expect(plan.fetchArgs).toEqual([
      "fetch",
      "origin",
      "+refs/heads/feature/x:refs/remotes/origin/feature/x",
    ]);
    expect(plan.mergeTargets).toEqual(["origin/feature/x"]);
  });
});

describe("against real git", () => {
  let root: string;
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd,
      encoding: "utf8",
    });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "phoebe-merge-order-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("every merge target resolves without another fetch after the plan's fetch", () => {
    const origin = join(root, "origin");
    execFileSync("git", ["init", "-q", "-b", "main", origin]);
    writeFileSync(join(origin, "a.txt"), "a\n");
    git(origin, "add", ".");
    git(origin, "commit", "-qm", "base");
    git(origin, "checkout", "-qb", "blocker");
    writeFileSync(join(origin, "b.txt"), "b\n");
    git(origin, "add", ".");
    git(origin, "commit", "-qm", "blocker");
    git(origin, "update-ref", "refs/pull/7/head", "HEAD");
    const blockerSha = git(origin, "rev-parse", "HEAD").trim();
    git(origin, "checkout", "-q", "main");

    const clone = join(root, "clone");
    execFileSync("git", ["clone", "-q", origin, clone]);
    const plan = mergeOrderPlan([asPrNumber(7)], "main");
    git(clone, ...plan.fetchArgs);
    rmSync(origin, { recursive: true, force: true });

    expect(git(clone, "rev-parse", blockerRef(asPrNumber(7))).trim()).toBe(blockerSha);
    for (const target of plan.mergeTargets) {
      expect(() => git(clone, "rev-parse", "--verify", target)).not.toThrow();
    }
  });
});
