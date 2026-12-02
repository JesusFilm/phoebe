// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AlertMessage, LocalAlertEvent } from "phoebe-agent/contracts";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { App } from "./app.tsx";
import { SETTINGS_HREF } from "./route.ts";
import { bridge } from "./test-fixture.ts";

const roots: Root[] = [];
const shown: string[] = [];

class Recorded {
  static requestPermission = (): Promise<string> => Promise.resolve("granted");
  onclick: ((event: Event) => unknown) | null = null;
  constructor(_title: string, init: { body: string }) {
    shown.push(init.body);
  }
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
  vi.stubGlobal("Notification", Recorded);
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
});

afterEach(() => {
  for (const root of roots) act(() => root.unmount());
  roots.length = 0;
  shown.length = 0;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.location.hash = "";
});

const DARK: AlertMessage = {
  schema: 1,
  kind: "alert",
  condition: "dark",
  state: "raised",
  deployment: { name: "acme-site", keyFingerprint: "ff00" },
  since: "2026-09-18T09:55:00.000Z",
  detail: "no heartbeat for 5 min",
  text: "acme-site: dark (no heartbeat for 5 min)",
  url: "https://relay.example/#/d/ff00",
};

function listened() {
  const base = bridge();
  const local: ((event: LocalAlertEvent) => void)[] = [];
  let subscribed = 0;
  const counted: typeof base = {
    ...base,
    installs: {
      ...base.installs,
      alerts: (onAlert) => {
        subscribed += 1;
        local.push(onAlert);
        return () => local.splice(local.indexOf(onAlert), 1);
      },
    },
    remotes: {
      ...base.remotes,
      alerts: () => {
        subscribed += 1;
        return () => undefined;
      },
    },
  };
  return {
    bridge: counted,
    subscribed: () => subscribed,
    alert: async () => {
      await act(async () => {
        for (const onAlert of local) {
          onAlert({ type: "alert", install: "/repos/acme", at: DARK.since, alert: DARK });
        }
      });
    },
  };
}

test("flipping notifications keeps the alert subscriptions and is read when an alert lands", async () => {
  window.location.hash = SETTINGS_HREF;
  const companion = listened();
  const box = document.createElement("div");
  document.body.append(box);
  const root = createRoot(box);
  roots.push(root);
  await act(async () => root.render(<App surface="companion" bridge={companion.bridge} />));
  const subscribed = companion.subscribed();
  const checkbox = [...box.querySelectorAll<HTMLLabelElement>("label")]
    .find((label) => label.textContent?.includes("Desktop notifications"))!
    .querySelector<HTMLInputElement>('input[type="checkbox"]')!;

  await companion.alert();
  expect(shown).toEqual(["dark (no heartbeat for 5 min)"]);

  await act(async () => checkbox.click());
  expect(checkbox.checked).toBe(false);
  await companion.alert();
  expect(shown).toHaveLength(1);

  await act(async () => checkbox.click());
  expect(checkbox.checked).toBe(true);
  await companion.alert();
  expect(shown).toHaveLength(2);

  expect(companion.subscribed()).toBe(subscribed);
});
