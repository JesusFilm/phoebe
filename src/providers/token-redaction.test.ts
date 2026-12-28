import { describe, expect, test } from "vite-plus/test";
import { streamRedactor } from "./token-redaction.ts";

const TOKEN = "unit-token-7391";

describe("streamRedactor", () => {
  test("replaces a token split at any point, and loses nothing else", () => {
    const text = `before ${TOKEN} after unit-`;
    for (let at = 0; at <= text.length; at += 1) {
      const stream = streamRedactor([TOKEN]);
      const out = [stream.push(text.slice(0, at)), stream.push(text.slice(at)), stream.flush()];
      expect(out.join("")).toBe("before [redacted] after unit-");
    }
  });

  test("holds nothing back when there is no token", () => {
    expect(streamRedactor([]).push("as it came")).toBe("as it came");
  });
});
