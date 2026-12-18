import { describe, expect, test } from "vite-plus/test";
import {
  capToolText,
  checkToolArguments,
  redactToolArguments,
  UNIT_TOOL_TEXT_CAP_BYTES,
  validateUnitTools,
} from "./unit-tool.ts";

describe("capToolText", () => {
  test("leaves text under the cap alone", () => {
    expect(capToolText("short")).toBe("short");
  });

  test("keeps the head by default and says how much was cut", () => {
    const text = `START${"x".repeat(UNIT_TOOL_TEXT_CAP_BYTES * 2)}END`;
    const capped = capToolText(text);
    expect(Buffer.byteLength(capped)).toBeLessThanOrEqual(UNIT_TOOL_TEXT_CAP_BYTES);
    expect(capped.startsWith("START")).toBe(true);
    expect(capped).not.toContain("END");
    expect(capped).toMatch(/bytes cut from the end/);
  });

  test("keeps the tail for logs", () => {
    const text = `START${"x".repeat(UNIT_TOOL_TEXT_CAP_BYTES * 2)}Error: boom`;
    const capped = capToolText(text, "tail");
    expect(Buffer.byteLength(capped)).toBeLessThanOrEqual(UNIT_TOOL_TEXT_CAP_BYTES);
    expect(capped.endsWith("Error: boom")).toBe(true);
    expect(capped).not.toContain("START");
    expect(capped).toMatch(/^\[phoebe: \d+ bytes cut from the start/);
  });

  test("never splits a multi-byte character into a replacement mark", () => {
    const capped = capToolText("é".repeat(UNIT_TOOL_TEXT_CAP_BYTES), "tail");
    expect(capped).not.toContain("\uFFFD");
  });
});

describe("checkToolArguments", () => {
  const schema = {
    type: "object",
    properties: {
      id: { type: "integer" },
      mode: { type: "string", enum: ["a", "b"] },
      tags: { type: "array", items: { type: "string" } },
    },
    required: ["id"],
    additionalProperties: false,
  } as const;

  test("passes arguments that match", () => {
    expect(checkToolArguments({ id: 3, mode: "a", tags: ["x"] }, schema)).toEqual([]);
  });

  test("names every problem it finds", () => {
    expect(checkToolArguments({ id: 1.5, mode: "c", tags: [1], extra: true }, schema)).toEqual([
      "arguments.id must be integer (got number)",
      'arguments.mode must be one of ["a","b"]',
      "arguments.tags[0] must be string (got integer)",
      "arguments.extra is not a known argument",
    ]);
    expect(checkToolArguments({}, schema)).toEqual(["arguments.id is required"]);
  });
});

describe("validateUnitTools", () => {
  const tool = {
    name: "post_digest",
    description: "Post the digest.",
    inputSchema: { type: "object" },
    handler: () => "ok",
  };

  test("accepts well-formed tools", () => {
    expect(validateUnitTools([tool], "kind")).toEqual([tool]);
  });

  test.each([
    [[{ ...tool, name: "Bad-Name" }], /name must be lowercase/],
    [[tool, tool], /already taken/],
    [[{ ...tool, description: " " }], /description/],
    [[{ ...tool, inputSchema: { type: "string" } }], /inputSchema/],
    [[{ ...tool, handler: "no" }], /handler/],
    [[{ ...tool, timeoutMs: 120_000 }], /timeoutMs/],
    ["nope", /must be an array/],
  ])("refuses %j", (candidate, problem) => {
    expect(() => validateUnitTools(candidate, "kind")).toThrow(problem);
  });

  test("refuses a name a shared tool holds", () => {
    expect(() => validateUnitTools([{ ...tool, name: "get_unit" }], "kind", ["get_unit"])).toThrow(
      /already taken/,
    );
  });
});

describe("redactToolArguments", () => {
  test("hides secret-named keys and token-shaped values", () => {
    const line = redactToolArguments({
      api_key: "abc",
      note: "use ghp_abcdefghijklmnopqrstuvwxyz0123 here", // gitleaks:allow
      nested: { password: "p" },
    });
    expect(line).not.toContain('abc"');
    expect(line).not.toContain("ghp_");
    expect(line).toContain("[redacted]");
    expect(JSON.parse(line).nested.password).toBe("[redacted]");
  });

  test("shortens long values", () => {
    expect(redactToolArguments({ body: "x".repeat(500) })).toMatch(/…\(500 chars\)/);
  });
});

describe("checkToolArguments edge cases", () => {
  test("compares enum containers by value", () => {
    const schema = {
      type: "object",
      properties: { mode: { type: "object", enum: [{ a: 1 }] } },
    } as never;
    expect(checkToolArguments({ mode: { a: 1 } }, schema)).toEqual([]);
  });

  test("does not treat inherited keys as supplied or declared", () => {
    const required = { type: "object", required: ["constructor"] } as never;
    expect(checkToolArguments({}, required)).toHaveLength(1);
    const closed = { type: "object", properties: {}, additionalProperties: false } as never;
    expect(checkToolArguments(JSON.parse('{"constructor":1}'), closed)).toHaveLength(1);
  });
});
