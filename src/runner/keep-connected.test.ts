import { expect, onTestFinished, test } from "vite-plus/test";
import { CONNECT_MS, RunnerError, type RunnerConnection } from "./connect.ts";
import { keepConnected, RECONNECT_MS } from "./keep-connected.ts";

type Step = "refuse" | "connect";

function follow(steps: readonly Step[]) {
  const seen: string[] = [];
  const open: { lose(): void }[] = [];
  let tries = 0;
  const connect = (): Promise<RunnerConnection> => {
    const step = steps[tries++] ?? "refuse";
    if (step === "refuse") return Promise.reject(new Error("no answer"));
    let lose = (): void => {};
    const lost = new Promise<RunnerError>((resolve) => {
      lose = () => resolve(new RunnerError("lost", "gone"));
    });
    open.push({ lose });
    return Promise.resolve({ lost, close: async () => lose() } as unknown as RunnerConnection);
  };
  const kept = keepConnected(
    { connect, reconnectMs: 1 },
    {
      onConnected: () => void seen.push("connected"),
      onLost: (why) => void seen.push(`lost ${why.problem}`),
      onRefused: (why) => void seen.push(`refused ${(why as Error).message}`),
    },
  );
  onTestFinished(() => kept.close());
  return { kept, seen, open, tries: () => tries };
}

test("it tries until it is connected, and again once the connection is lost", async () => {
  const { seen, open } = follow(["refuse", "connect", "refuse", "connect"]);
  await expect.poll(() => seen).toEqual(["refused no answer", "connected"]);
  open[0]!.lose();
  await expect.poll(() => seen.slice(2)).toEqual(["lost lost", "refused no answer", "connected"]);
});

test("the first try is over once it succeeded or failed", async () => {
  const refused = follow(["refuse", "connect"]);
  await refused.kept.tried;
  expect(refused.seen).toEqual(["refused no answer"]);
  const connected = follow(["connect"]);
  await connected.kept.tried;
  expect(connected.seen).toEqual(["connected"]);
});

test("closing it drops the connection, says nothing and ends the tries", async () => {
  const { kept, seen, tries } = follow(["connect", "connect"]);
  await kept.tried;
  await kept.close();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(seen).toEqual(["connected"]);
  expect(tries()).toBe(1);
});

test("no more than 30 seconds pass between two tries", () => {
  expect(CONNECT_MS + RECONNECT_MS).toBeLessThanOrEqual(30_000);
});
