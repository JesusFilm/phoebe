import { describe, expect, test } from "vite-plus/test";
import { validateUserConfig, type PhoebeUserConfig } from "../src/config-schema.ts";
import { configDirProblem, DEFAULT_TENANT_CONFIG_DIR, readConfigDir } from "./config-dir.ts";

describe("readConfigDir", () => {
  test("absent field ⇒ default '.' (co-located)", () => {
    expect(readConfigDir({})).toBe(DEFAULT_TENANT_CONFIG_DIR);
    expect(readConfigDir({ repoSlug: "acme/widget" })).toBe(".");
  });

  test("accepts a relative asset subdir", () => {
    expect(readConfigDir({ configDir: ".phoebe" })).toBe(".phoebe");
    expect(readConfigDir({ configDir: "deploy/phoebe" })).toBe("deploy/phoebe");
    expect(readConfigDir({ configDir: "." })).toBe(".");
  });

  test("rejects an absolute path", () => {
    expect(() => readConfigDir({ configDir: "/etc/phoebe" })).toThrow(/configDir/);
  });

  test("rejects a `..` escape", () => {
    expect(() => readConfigDir({ configDir: "../sibling" })).toThrow(/\.\./);
    expect(() => readConfigDir({ configDir: "a/../../b" })).toThrow(/\.\./);
  });

  test("rejects empty / non-string", () => {
    expect(() => readConfigDir({ configDir: "" })).toThrow(/configDir/);
    expect(() => readConfigDir({ configDir: "   " })).toThrow(/configDir/);
    expect(() => readConfigDir({ configDir: 42 })).toThrow(/configDir/);
  });
});

describe("the supervisor's read and config validation", () => {
  const userConfig = (configDir: unknown) =>
    ({
      repoSlug: "acme/widget",
      repoUrl: "https://github.com/acme/widget.git",
      installCommand: "npm ci",
      checkCommand: "npm run check",
      testCommand: "npm test",
      configDir,
    }) as PhoebeUserConfig;

  test.each([".", ".phoebe", "deploy/phoebe", "a/..b", "deploy\\phoebe"])(
    "both accept %j",
    (configDir) => {
      expect(configDirProblem(configDir)).toBeNull();
      expect(readConfigDir({ configDir })).toBe(configDir);
      expect(() => validateUserConfig(userConfig(configDir))).not.toThrow();
    },
  );

  test.each([
    ["", "blank"],
    ["   ", "blank"],
    [42, "blank"],
    [null, "blank"],
    ["/etc/phoebe", "absolute"],
    ["..", "escapes"],
    ["../sibling", "escapes"],
    ["a/../../b", "escapes"],
    ["a\\..\\b", "escapes"],
  ])("both reject %j", (configDir, problem) => {
    expect(configDirProblem(configDir)).toBe(problem);
    expect(() => readConfigDir({ configDir })).toThrow(/configDir/);
    expect(() => validateUserConfig(userConfig(configDir))).toThrow(/configDir/);
  });
});
