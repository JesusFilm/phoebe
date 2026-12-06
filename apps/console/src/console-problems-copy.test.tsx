// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { ConsoleView } from "./console-view.tsx";
import type { RailProblem } from "./local-install.ts";
import { bridge, install } from "./test-fixture.ts";

const INSTALL = install({ dir: "/repos/phoebe", name: "phoebe", state: "running" });

const PROBLEMS: RailProblem[] = [
  { level: "error", text: "acme/a: the container exited (code 1)" },
  {
    level: "warning",
    text: "acme/b: git push failed\nremote: Permission denied\nfatal: unable to access the repository",
  },
];

const roots: Root[] = [];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia = ((media: string) => ({
    media,
    matches: false,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});

afterEach(() => {
  for (const root of roots) act(() => root.unmount());
  roots.length = 0;
  document.body.replaceChildren();
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, "clipboard");
});

function clipboard(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
}

async function openList(tenant: string | null = null): Promise<HTMLElement> {
  const box = document.createElement("div");
  document.body.append(box);
  const root = createRoot(box);
  roots.push(root);
  await act(async () =>
    root.render(
      <ConsoleView
        bridge={bridge({ logs: [] })}
        install={INSTALL}
        host={null}
        problems={PROBLEMS}
        tenant={tenant}
        onSettings={() => undefined}
      />,
    ),
  );
  const toggle = box.querySelector<HTMLButtonElement>(".console-problems-toggle");
  if (toggle === null) throw new Error("no problems toggle in the header");
  await act(async () => toggle.click());
  return box;
}

function copyButton(box: HTMLElement): HTMLButtonElement {
  const found = box.querySelector<HTMLButtonElement>('[aria-label="Copy the problems"]');
  if (found === null) throw new Error("no copy button on the problems list");
  return found;
}

describe("copying the problems list", () => {
  test("sits on the open list, labelled", async () => {
    const box = await openList();
    expect(box.querySelector(".console-problem-list")).not.toBeNull();
    expect(copyButton(box).title).toBe("Copy the problems");
  });

  test("puts every problem on the clipboard in list order, under whose they are", async () => {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    clipboard(writeText);
    const box = await openList();

    await act(async () => copyButton(box).click());

    expect(writeText).toHaveBeenCalledWith(
      [
        "Problems in phoebe",
        "Error — acme/a: the container exited (code 1)",
        "Warning — acme/b: git push failed",
        "remote: Permission denied",
        "fatal: unable to access the repository",
      ].join("\n"),
    );
  });

  test("names the tenant when the list is a tenant's", async () => {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    clipboard(writeText);
    const box = await openList("acme/a");

    await act(async () => copyButton(box).click());

    expect(writeText.mock.calls[0]?.[0].split("\n")[0]).toBe("Problems in acme/a");
  });

  test("shows a check for a moment after the copy", async () => {
    clipboard(() => Promise.resolve());
    const box = await openList();
    vi.useFakeTimers();

    await act(async () => copyButton(box).click());
    expect(copyButton(box).dataset.copied).toBe("true");
    expect(copyButton(box).title).toBe("Copied");

    await act(async () => vi.advanceTimersByTime(2000));
    expect(copyButton(box).dataset.copied).toBe("false");
  });

  test("a refused write, or no clipboard at all, leaves the button as it was", async () => {
    clipboard(() => Promise.reject(new Error("Document is not focused.")));
    const refused = await openList();
    await act(async () => copyButton(refused).click());
    expect(copyButton(refused).dataset.copied).toBe("false");

    Reflect.deleteProperty(navigator, "clipboard");
    const absent = await openList();
    await act(async () => copyButton(absent).click());
    expect(copyButton(absent).dataset.copied).toBe("false");
  });
});
