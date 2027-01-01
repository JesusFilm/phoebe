import { writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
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

  test(
    "an agent killed for memory is lost, and a command that was leaves a note",
    SLOW,
    async () => {
      const base = { ...process.env };
      const secret = takeContainerSecret(base)!;
      const env = buildEngineChildEnv({
        base,
        tenantEnv: {},
        runner: { secret, slug: SLUGS[0]! },
      });
      const runner = await connectToRunner(takeRunnerAddress(env)!);
      onTestFinished(() => runner.close());
      const promptOf = (prompt: string) => {
        const w = world();
        writeFileSync(join(w.root, "issue.md"), `${prompt} #{{ISSUE_NUMBER}}`);
        return w;
      };

      const greedyAgent = await work(promptOf("AGENT USES ALL MEMORY"), [], {
        runner,
        until: (records) => records.length >= 3,
      });
      expect(
        greedyAgent.records.map(({ outcome, quarantined }) => [outcome, quarantined]),
        greedyAgent.log,
      ).toEqual([
        ["lost", false],
        ["lost", false],
        ["lost", true],
      ]);
      expect(greedyAgent.records[0]!.detail).toContain("memory limit is 2 GiB");
      const comments = greedyAgent.writes.filter((write) => write.startsWith("comment"));
      expect(comments).toEqual([expect.stringContaining("memory limit is 2 GiB")]);
      expect(await runner.listClones()).toEqual([]);

      const w = promptOf("COMMAND USES ALL MEMORY");
      const greedyCommand = await work(w, [], { runner });
      expect(greedyCommand.record, greedyCommand.log).toMatchObject({
        outcome: "completed",
        memoryKills: expect.any(Number),
      });
      expect(pushedLog(w)).toEqual(["work"]);
    },
  );
});
