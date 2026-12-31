import { describe, expect, test } from "vite-plus/test";
import { RESTART_WINDOW_MS, watchForOutage } from "./container-outage.ts";
import type { ContainerOutage } from "./contracts/container-outage.ts";
import { RunnerError } from "./runner/connect.ts";

const NOW = Date.parse("2026-05-05T00:00:00.000Z");
const unreachable = new RunnerError("unreachable", "The runner at x did not answer: ECONNREFUSED.");
const lost = new RunnerError("lost", "The connection to the runner was lost.");

function watching() {
  const told: (ContainerOutage | null)[] = [];
  let clock = NOW;
  const watch = watchForOutage({ onChange: (outage) => told.push(outage), now: () => clock });
  const start = (id: string): void => {
    watch.up(id);
    watch.down(lost);
  };
  return { watch, told, start, advance: (ms: number) => void (clock += ms) };
}

describe("why a tenant's container cannot be used", () => {
  test.each([
    [unreachable, "not-answering", "does not answer", "phoebe start"],
    [new Error("no idea"), "not-answering", "does not answer", "phoebe start"],
    [new RunnerError("key", "x"), "key", "does not have the engine's key", "phoebe stop"],
    [new RunnerError("too-old", "It is version 3."), "too-old", "version 3", "npm install"],
    [new RunnerError("image", "It lacks git."), "image", "lacks git", "Dockerfile"],
    [new RunnerError("stopping", "x"), "not-answering", "is stopping", "phoebe start"],
  ])("%s has a reason, a message and a fix of its own", (error, reason, problem, fix) => {
    const { watch, told } = watching();
    watch.down(error);
    expect(told).toEqual([
      {
        reason,
        problem: expect.stringContaining(problem),
        fix: expect.stringContaining(fix),
        since: new Date(NOW).toISOString(),
      },
    ]);
  });

  test("an engine without a key says so", () => {
    const { watch, told } = watching();
    watch.noKey();
    expect(told).toMatchObject([{ reason: "key", problem: expect.stringContaining("no key") }]);
  });

  test("it is told once per reason, with the time it went down, and again when it is back", () => {
    const { watch, told, advance } = watching();
    watch.up("a");
    watch.down(lost);
    advance(5_000);
    watch.down(unreachable);
    advance(5_000);
    watch.down(new RunnerError("key", "x"));
    watch.up("b");
    watch.up("b");
    const since = new Date(NOW).toISOString();
    expect(told).toEqual([
      null,
      expect.objectContaining({ reason: "not-answering", since }),
      expect.objectContaining({ reason: "key", since }),
      null,
    ]);
  });
});

describe("a container that keeps restarting", () => {
  test("is one whose runner started again three times in ten minutes", () => {
    const { told, start } = watching();
    for (const id of ["a", "b", "c", "d"]) start(id);
    const reasons = told.flatMap((outage) => (outage === null ? [] : [outage.reason]));
    expect(reasons).toEqual(["not-answering", "not-answering", "not-answering", "restarting"]);
  });

  test("is not one whose connection was lost under the same runner", () => {
    const { told, start } = watching();
    for (const id of ["a", "a", "a", "a"]) start(id);
    expect(told.at(-1)).toMatchObject({ reason: "not-answering" });
  });

  test("is one that does not answer once the restarts are long ago", () => {
    const { watch, told, start, advance } = watching();
    for (const id of ["a", "b", "c", "d"]) start(id);
    advance(RESTART_WINDOW_MS);
    watch.down(unreachable);
    expect(told.at(-1)).toMatchObject({ reason: "not-answering" });
  });

  test("keeps a clearer reason when there is one", () => {
    const { watch, told, start } = watching();
    for (const id of ["a", "b", "c", "d"]) start(id);
    watch.down(new RunnerError("key", "x"));
    expect(told.at(-1)).toMatchObject({ reason: "key" });
  });
});
