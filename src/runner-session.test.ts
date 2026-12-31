import { describe, expect, test } from "vite-plus/test";
import { DEFAULT_RUNNER_PORT } from "./runner/protocol.ts";
import { takeRunnerAddress } from "./runner-session.ts";

const KEY = "c".repeat(64);

describe("takeRunnerAddress", () => {
  test("takes the host and the key, and leaves neither for a command to inherit", () => {
    const env = { PHOEBE_RUNNER_HOST: "tenant-a", PHOEBE_RUNNER_KEY: KEY, PATH: "/bin" };
    expect(takeRunnerAddress(env)).toEqual({
      host: "tenant-a",
      port: DEFAULT_RUNNER_PORT,
      key: Buffer.from(KEY, "hex"),
    });
    expect(env).toEqual({ PATH: "/bin" });
  });

  test("is null when the bootstrapper named no runner", () => {
    expect(takeRunnerAddress({})).toBeNull();
    expect(takeRunnerAddress({ PHOEBE_RUNNER_KEY: KEY })).toBeNull();
  });
});
