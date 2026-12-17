import { EventEmitter } from "node:events";
import { describe, expect, test } from "vite-plus/test";
import { createWakeListener, isWakeMessage, WAKE } from "./wake.ts";

describe("the wake message", () => {
  test('is `{ type: "wake" }` and nothing else', () => {
    expect(isWakeMessage({ type: WAKE })).toBe(true);
    expect(isWakeMessage({ type: "wake", tenant: "acme/widget" })).toBe(true);
    expect(isWakeMessage({ type: "phoebe:manual-run" })).toBe(false);
    expect(isWakeMessage("wake")).toBe(false);
    expect(isWakeMessage(null)).toBe(false);
  });
});

describe("createWakeListener", () => {
  test("is null with no channel to listen on", () => {
    expect(createWakeListener({})).toBeNull();
  });

  test("calls every listener on a wake, and none after dispose", () => {
    const channel = new EventEmitter();
    const wakes = createWakeListener({
      on: (event, listener) => channel.on(event, listener),
      off: (event, listener) => channel.off(event, listener),
    })!;
    let heard = 0;
    wakes.onWake(() => (heard += 1));
    channel.emit("message", { type: WAKE });
    channel.emit("message", { type: "other" });
    expect(heard).toBe(1);

    wakes.dispose();
    expect(channel.listenerCount("message")).toBe(0);
    channel.emit("message", { type: WAKE });
    expect(heard).toBe(1);
  });
});
