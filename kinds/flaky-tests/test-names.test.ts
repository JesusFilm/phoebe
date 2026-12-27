import { describe, expect, test } from "vite-plus/test";
import { cleanLog, fileResolver, parseNamedTests, testsInLog } from "./test-names.ts";

describe("cleanLog", () => {
  test("drops timestamps and colours, so a coloured name still matches", () => {
    const raw =
      "\uFEFF2026-12-01T10:00:00.1234567Z start\r\n" +
      "2026-12-01T10:00:01.0000000Z \u001b[31mFAIL\u001b[39m a.test.ts \u001b[2m>\u001b[22m adds";
    expect(cleanLog(raw)).toBe("start\r\nFAIL a.test.ts > adds");
  });

  test("redacts secret-shaped text before anything else reads the log", () => {
    expect(cleanLog("DEPLOY_TOKEN=hunter2hunter2")).toBe("DEPLOY_TOKEN=[redacted]");
  });
});

describe("parseNamedTests", () => {
  test("reads each job's tests, and drops an entry that has no test list", () => {
    const text = JSON.stringify({
      jobs: [
        { id: 1, tests: [{ test: " adds ", file: "a.test.ts" }, { test: "no file" }, "junk"] },
        { id: "2", tests: [] },
        { id: 3 },
      ],
    });
    expect(parseNamedTests(text)).toEqual(
      new Map([
        [1, [{ test: "adds", file: "a.test.ts" }]],
        [2, []],
      ]),
    );
  });

  test("anything else is no answer", () => {
    expect(parseNamedTests("not json")).toBeNull();
    expect(parseNamedTests('{"tests":[]}')).toBeNull();
  });
});

describe("testsInLog", () => {
  const log = ["setup", "FAIL a.test.ts > adds", "  Error: expected 2, got 3", "done"].join("\n");

  test("keeps a name and file the log has, once, with the lines around it", () => {
    const named = { test: "adds", file: "a.test.ts" };
    const kept = testsInLog(log, [named, named]);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.excerpt).toContain("expected 2, got 3");
  });

  test("drops a name or a file the log does not have", () => {
    expect(
      testsInLog(log, [
        { test: "subtracts", file: "a.test.ts" },
        { test: "adds", file: "src/a.test.ts" },
        { test: "", file: "a.test.ts" },
      ]),
    ).toEqual([]);
  });

  test("the excerpt shows the failure of the named file, not other files' tests of that name", () => {
    const filler = Array.from({ length: 60 }, (_, i) => `line ${i}`);
    const shared = [
      ...["c", "d", "e", "a", "b"].flatMap((name) => [`PASS ${name}.test.ts`, "  renders"]),
      ...filler,
      "FAIL a.test.ts > renders",
      "Error: a broke",
      ...filler,
      "FAIL b.test.ts > renders",
      "Error: b broke",
    ].join("\n");
    const [a, b] = testsInLog(shared, [
      { test: "renders", file: "a.test.ts" },
      { test: "renders", file: "b.test.ts" },
    ]);
    expect(a!.excerpt).toContain("a broke");
    expect(a!.excerpt).not.toContain("b broke");
    expect(b!.excerpt).toContain("b broke");
  });

  test("an excerpt stays bounded however long the lines are", () => {
    const long = `adds a.test.ts ${"x".repeat(100_000)}`;
    const [kept] = testsInLog(long, [{ test: "adds", file: "a.test.ts" }]);
    expect(kept!.excerpt.length).toBeLessThanOrEqual(6_000);
  });
});

describe("fileResolver", () => {
  const resolve = fileResolver([
    "apps/web/src/cart.test.ts",
    "apps/web/src/index.test.ts",
    "apps/api/src/index.test.ts",
    "test/smoke.test.ts",
  ]);

  test.each([
    ["apps/web/src/cart.test.ts", "apps/web/src/cart.test.ts"],
    ["src/cart.test.ts", "apps/web/src/cart.test.ts"],
    ["./src/cart.test.ts:12:5", "apps/web/src/cart.test.ts"],
    ["../web/src/cart.test.ts", "apps/web/src/cart.test.ts"],
    ["/home/runner/work/acme/acme/apps/web/src/cart.test.ts", "apps/web/src/cart.test.ts"],
    ["file:///app/test/smoke.test.ts", "test/smoke.test.ts"],
    ["D:\\a\\acme\\acme\\test\\smoke.test.ts", "test/smoke.test.ts"],
    ["/home/runner/work/acme/acme/apps/api/src/index.test.ts", "apps/api/src/index.test.ts"],
  ])("%s is %s", (printed, file) => {
    expect(resolve(printed)).toBe(file);
  });

  test("a path that matches several files, or none, resolves to nothing", () => {
    expect(resolve("src/index.test.ts")).toBeNull();
    expect(resolve("/build/src/index.test.ts")).toBeNull();
    expect(resolve("src/gone.test.ts")).toBeNull();
    expect(resolve("other/cart.test.ts")).toBeNull();
    expect(resolve("art.test.ts")).toBeNull();
  });

  test("an absolute path to a file only another branch has is not taken for its namesake", () => {
    for (const path of [
      "/home/runner/work/acme/acme/apps/new/src/cart.test.ts",
      "/home/runner/work/acme/acme/node_modules/x/cart.test.ts",
      "/build/apps/new/src/cart.test.ts",
      "/build/cart.test.ts",
    ]) {
      expect(resolve(path)).toBeNull();
    }
  });
});
