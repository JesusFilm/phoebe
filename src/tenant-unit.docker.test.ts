import { connect } from "node:net";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { buildEngineChildEnv } from "../bootstrap/engine-child-env.ts";
import { pushedFile, pushedLog, work, world } from "./issue-run-harness.ts";
import { DEFAULT_RUNNER_PORT } from "./runner/protocol.ts";
import { connectToRunner } from "./runner/connect.ts";
import { takeRunnerAddress } from "./runner-session.ts";
import {
  CONTAINER_SECRET_ENV,
  runnerKeyOf,
  takeContainerSecret,
  tenantServiceName,
} from "./tenant-keys.ts";

const SLUGS = process.env["PHOEBE_TENANTS_TEST_SLUGS"]?.split(",") ?? [];
const SLOW = { timeout: 120_000 };

const reaches = (host: string): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect({ host, port: DEFAULT_RUNNER_PORT, timeout: 5_000 });
    const answer = (reached: boolean) => (): void => {
      socket.destroy();
      resolve(reached);
    };
    socket.on("connect", answer(true));
    socket.on("error", answer(false));
    socket.on("timeout", answer(false));
  });

describe.runIf(SLUGS.length > 0)("in the orchestrator's container", () => {
  test("every tenant's runner is in reach by name", async () => {
    for (const slug of SLUGS) expect(await reaches(tenantServiceName(slug))).toBe(true);
  });

  test(
    "an engine works a unit in its tenant's container, with that tenant's key",
    SLOW,
    async () => {
      const [slug, other] = SLUGS as [string, string];
      const base = { ...process.env };
      const secret = takeContainerSecret(base)!;
      const env = buildEngineChildEnv({ base, tenantEnv: {}, runner: { secret, slug } });
      expect(env[CONTAINER_SECRET_ENV]).toBeUndefined();
      expect(Object.values(env)).not.toContain(runnerKeyOf(secret, other));

      const address = takeRunnerAddress(env)!;
      const wrongTenant = connectToRunner({ ...address, host: tenantServiceName(other) });
      await expect(wrongTenant).rejects.toMatchObject({ problem: "key" });

      const runner = await connectToRunner(address);
      onTestFinished(() => runner.close());
      const w = world();
      const { record, log } = await work(w, [], { runner });
      expect(record, log).toMatchObject({ outcome: "completed" });
      expect(pushedLog(w)).toEqual(["work"]);
      expect(pushedFile(w, "made.txt")).toMatch(/^made by phoebe-unit-\d+ with a tool$/);
      expect(await runner.listClones()).toEqual([]);
    },
  );
});
