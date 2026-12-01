import { describe, expect, test } from "vite-plus/test";
import { DEPLOYMENT_SCHEMA } from "./deployment.ts";
import { DEPLOYMENT_SCHEMA as MIRRORED } from "./index.mjs";

describe("DEPLOYMENT_SCHEMA", () => {
  test("the .mjs mirror carries the same value the .ts declares", () => {
    expect(MIRRORED).toBe(DEPLOYMENT_SCHEMA);
  });

  test("it is an integer — a reader compares it, it does not parse it", () => {
    expect(Number.isInteger(DEPLOYMENT_SCHEMA)).toBe(true);
  });
});
