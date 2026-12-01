import { describe, expect, test } from "vite-plus/test";
import { SLOT_ACQUIRE, SLOT_GRANTED, SLOT_RELEASE } from "../src/slot-client.ts";
import { attachBroker, type BrokerChild } from "./broker-ipc.ts";
import { createSlotBroker } from "./slot-broker.ts";

function fakeChild(): BrokerChild & {
  emitMessage: (m: unknown) => void;
  emitExit: () => void;
  sent: unknown[];
} {
  const messageListeners: Array<(m: unknown) => void> = [];
  const exitListeners: Array<() => void> = [];
  const sent: unknown[] = [];
  return {
    on: (event, listener) => {
      if (event === "message") messageListeners.push(listener as (m: unknown) => void);
      else exitListeners.push(listener as () => void);
    },
    send: (message) => sent.push(message),
    emitMessage: (m) => messageListeners.forEach((l) => l(m)),
    emitExit: () => exitListeners.forEach((l) => l()),
    sent,
  };
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe("attachBroker", () => {
  test("an acquire request is granted (and a message sent back) when a slot is free", async () => {
    const broker = createSlotBroker({ capacity: 1, floorBudget: 0 });
    const child = fakeChild();
    attachBroker({ owner: "acme/widget", broker, child });

    child.emitMessage({ type: SLOT_ACQUIRE });
    await tick();
    expect(child.sent).toEqual([{ type: SLOT_GRANTED }]);
    expect(broker.inUse).toBe(1);
  });

  test("a release frees the child's slot", async () => {
    const broker = createSlotBroker({ capacity: 1, floorBudget: 0 });
    const child = fakeChild();
    attachBroker({ owner: "acme/widget", broker, child });
    child.emitMessage({ type: SLOT_ACQUIRE });
    await tick();
    child.emitMessage({ type: SLOT_RELEASE });
    expect(broker.inUse).toBe(0);
  });

  test("two children share the cap; the second waits until the first releases", async () => {
    const broker = createSlotBroker({ capacity: 1, floorBudget: 0 });
    const a = fakeChild();
    const b = fakeChild();
    attachBroker({ owner: "a", broker, child: a });
    attachBroker({ owner: "b", broker, child: b });

    a.emitMessage({ type: SLOT_ACQUIRE });
    b.emitMessage({ type: SLOT_ACQUIRE });
    await tick();
    expect(a.sent).toEqual([{ type: SLOT_GRANTED }]);
    expect(b.sent).toEqual([]);

    a.emitMessage({ type: SLOT_RELEASE });
    await tick();
    expect(b.sent).toEqual([{ type: SLOT_GRANTED }]);
  });

  test("a child's exit reclaims its held slot for waiters", async () => {
    const broker = createSlotBroker({ capacity: 1, floorBudget: 0 });
    const a = fakeChild();
    const b = fakeChild();
    attachBroker({ owner: "a", broker, child: a });
    attachBroker({ owner: "b", broker, child: b });
    a.emitMessage({ type: SLOT_ACQUIRE });
    b.emitMessage({ type: SLOT_ACQUIRE });
    await tick();
    expect(b.sent).toEqual([]);

    a.emitExit();
    await tick();
    expect(b.sent).toEqual([{ type: SLOT_GRANTED }]);
  });

  test("a grant onto a closed channel reclaims the slot instead of leaking it", async () => {
    const broker = createSlotBroker({ capacity: 1, floorBudget: 0 });
    const gone = fakeChild();
    (gone as { send: BrokerChild["send"] }).send = (_message, callback) =>
      callback?.(new Error("channel closed"));
    const b = fakeChild();
    attachBroker({ owner: "gone", broker, child: gone });
    attachBroker({ owner: "b", broker, child: b });

    gone.emitMessage({ type: SLOT_ACQUIRE });
    b.emitMessage({ type: SLOT_ACQUIRE });
    await tick();

    expect(b.sent).toEqual([{ type: SLOT_GRANTED }]);
  });

  test("a child with three pending acquires gets three untagged grants", async () => {
    const broker = createSlotBroker({ capacity: 3, floorBudget: 0 });
    const child = fakeChild();
    attachBroker({ owner: "a#work", broker, child });

    child.emitMessage({ type: SLOT_ACQUIRE });
    child.emitMessage({ type: SLOT_ACQUIRE });
    child.emitMessage({ type: SLOT_ACQUIRE });
    await tick();
    expect(child.sent).toEqual([
      { type: SLOT_GRANTED },
      { type: SLOT_GRANTED },
      { type: SLOT_GRANTED },
    ]);
    expect(broker.inUse).toBe(3);
  });

  test("a starved child is granted over the cap, and its exit restores the budget", async () => {
    const broker = createSlotBroker({ capacity: 1, floorBudget: 1 });
    const a = fakeChild();
    const b = fakeChild();
    const c = fakeChild();
    attachBroker({ owner: "a#work", broker, child: a });
    attachBroker({ owner: "b#intake", broker, child: b });
    attachBroker({ owner: "c#intake", broker, child: c });

    a.emitMessage({ type: SLOT_ACQUIRE });
    b.emitMessage({ type: SLOT_ACQUIRE });
    c.emitMessage({ type: SLOT_ACQUIRE });
    await tick();
    expect(b.sent).toEqual([{ type: SLOT_GRANTED }]);
    expect(c.sent).toEqual([]);
    expect(broker.inUse).toBe(2);

    b.emitExit();
    await tick();
    expect(c.sent).toEqual([{ type: SLOT_GRANTED }]);
    expect(broker.inUse).toBe(2);
  });
});
