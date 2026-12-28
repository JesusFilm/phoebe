import { describe, expect, test } from "vite-plus/test";
import { CONFIG_DEFAULTS, PROVIDER_NAMES } from "../config-schema.ts";
import { AGENT_PROVIDERS, orList, perProvider } from "./agent-providers.ts";

describe("the provider table", () => {
  test("claude, the default, comes first", () => {
    expect(PROVIDER_NAMES[0]).toBe(CONFIG_DEFAULTS.defaultProvider);
  });

  test("no two providers share a name or a command", () => {
    for (const field of ["name", "command"] as const) {
      const values = AGENT_PROVIDERS.map((provider) => provider[field]);
      expect(new Set(values).size, field).toBe(values.length);
    }
  });

  test("the values configs, telemetry and pages already rely on", () => {
    expect(AGENT_PROVIDERS.slice(0, 3)).toEqual([
      {
        name: "claude",
        command: "claude",
        label: "Claude Code",
        telemetryVendor: "anthropic",
        keyVariable: "ANTHROPIC_API_KEY",
      },
      {
        name: "cursor",
        command: "agent",
        label: "Cursor agent",
        telemetryVendor: "cursor",
        keyVariable: "CURSOR_API_KEY",
      },
      {
        name: "codex",
        command: "codex",
        label: "Codex",
        telemetryVendor: "openai",
        keyVariable: "CODEX_API_KEY",
      },
    ]);
  });

  test("perProvider keys a value by each name, in the table's order", () => {
    expect(Object.entries(perProvider(({ command }) => command))).toEqual(
      AGENT_PROVIDERS.map(({ name, command }) => [name, command]),
    );
  });
});

test("orList reads as a sentence does", () => {
  expect(orList(["claude"])).toBe("claude");
  expect(orList(["claude", "cursor", "codex"])).toBe("claude, cursor or codex");
});
