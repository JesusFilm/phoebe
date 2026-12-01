// @vitest-environment jsdom

import { act } from "react";
import type { ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { DesktopBridge, LogLine, LogsEnded, RunLine, VerbRun } from "phoebe-agent/contracts";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { ConsoleView } from "./console-view.tsx";
import { bridge, install } from "./test-fixture.ts";

const LINES = [
  "[phoebe] boot: engine source local",
  "[phoebe:JesusFilm/phoebe:work] cycle: 1 candidate",
  "[phoebe:JesusFilm/phoebe:research][issue 497][claude] Reading the ticket…",
];

const INSTALL = install({ dir: "/repos/phoebe", name: "phoebe", state: "running" });

function run(runId: string, said: readonly string[]): VerbRun {
  return {
    runId,
    install: INSTALL.dir,
    verb: "start",
    startedAt: "2026-09-18T12:00:00.000Z",
    lines: said.map((line): RunLine => ({ runId, stream: "stdout", line })),
  };
}

type Streams = {
  bridge: DesktopBridge;
  line: (line: string) => Promise<void>;
  end: (reason: string) => Promise<void>;
  started: (next: VerbRun) => Promise<void>;
  said: (line: string) => Promise<void>;
};

function streams(current: VerbRun | null = null): Streams {
  const base = bridge({ logs: LINES });
  const sink: {
    line?: (line: LogLine) => void;
    ended?: (end: LogsEnded) => void;
    runLine?: (line: RunLine) => void;
  } = {};
  let held = current;
  return {
    bridge: {
      ...base,
      logs: {
        ...base.logs,
        lines: (callback) => {
          sink.line = callback;
          return () => undefined;
        },
        ended: (callback) => {
          sink.ended = callback;
          return () => undefined;
        },
      },
      runs: {
        ...base.runs,
        current: () => Promise.resolve(held),
        lines: (callback) => {
          sink.runLine = callback;
          return () => undefined;
        },
      },
    },
    line: (line) => act(async () => sink.line?.({ install: INSTALL.dir, line })),
    end: (reason) => act(async () => sink.ended?.({ install: INSTALL.dir, reason })),
    started: (next) =>
      act(async () => {
        held = next;
        for (const line of next.lines) sink.runLine?.(line);
      }),
    said: (line) =>
      act(async () => {
        if (held === null) return;
        const said: RunLine = { runId: held.runId, stream: "stdout", line };
        held = { ...held, lines: [...held.lines, said] };
        sink.runLine?.(said);
      }),
  };
}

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
});

async function mount(element: ReactElement): Promise<HTMLElement> {
  const box = document.createElement("div");
  document.body.append(box);
  const root = createRoot(box);
  roots.push(root);
  await act(async () => root.render(element));
  return box;
}

function drawn(box: HTMLElement): string[] {
  return [...box.querySelectorAll(".logs-lines .log-line")].map((line) =>
    (line.textContent ?? "").trimEnd(),
  );
}

function control(box: HTMLElement, label: string): HTMLButtonElement {
  const found = box.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
  if (found === null) throw new Error(`no "${label}" button on the console`);
  return found;
}

function tabs(box: HTMLElement): HTMLButtonElement[] {
  return [...box.querySelectorAll<HTMLButtonElement>(".console-channel")];
}

function press(element: HTMLElement): Promise<void> {
  return act(async () => element.click());
}

async function open(box: HTMLElement, label: string): Promise<void> {
  const tab = tabs(box).find((one) => one.textContent === label);
  if (tab === undefined) throw new Error(`no "${label}" tab on the console`);
  await press(tab);
}

const CLEAR = "Clear the console";

describe("the clear button", () => {
  test("sits in the header, named, ahead of the gear", async () => {
    const box = await mount(
      <ConsoleView
        bridge={streams().bridge}
        install={INSTALL}
        host="linux"
        onSettings={() => undefined}
      />,
    );

    const clear = control(box, CLEAR);
    expect(clear.title).toBe(CLEAR);
    expect(clear.querySelector("svg")).not.toBeNull();
    const controls = [...(box.querySelector(".console-controls") as HTMLElement).children];
    expect(controls.indexOf(clear)).toBeLessThan(
      controls.indexOf(control(box, `Settings for ${INSTALL.name}`)),
    );
  });

  test("is disabled on a tab with nothing drawn: an empty console, and a cleared one", async () => {
    const quiet = await mount(
      <ConsoleView
        bridge={bridge({ logs: [] })}
        install={INSTALL}
        host={null}
        onSettings={() => undefined}
      />,
    );
    expect(control(quiet, CLEAR).disabled).toBe(true);

    const box = await mount(
      <ConsoleView
        bridge={streams().bridge}
        install={INSTALL}
        host={null}
        onSettings={() => undefined}
      />,
    );
    expect(control(box, CLEAR).disabled).toBe(false);

    await press(control(box, CLEAR));
    expect(control(box, CLEAR).disabled).toBe(true);
  });

  test("clears the tab that is open and leaves the other tabs their lines", async () => {
    const stream = streams();
    const box = await mount(
      <ConsoleView
        bridge={stream.bridge}
        install={INSTALL}
        host={null}
        onSettings={() => undefined}
      />,
    );

    await open(box, "phoebe:work");
    expect(drawn(box)).toEqual([LINES[1]]);

    await press(control(box, CLEAR));

    expect(drawn(box)).toEqual([]);
    expect(tabs(box).map((tab) => tab.textContent)).toContain("phoebe:work");

    await open(box, "all");
    expect(drawn(box)).toEqual([LINES[0], LINES[2]]);

    const next = "[phoebe:JesusFilm/phoebe:work] cycle: 2 candidates";
    await stream.line(next);
    expect(drawn(box)).toEqual([LINES[0], LINES[2], next]);
    await open(box, "phoebe:work");
    expect(drawn(box)).toEqual([next]);
  });

  test("a press on all takes every tab's lines, and the ending stays under them", async () => {
    const stream = streams();
    const box = await mount(
      <ConsoleView
        bridge={stream.bridge}
        install={INSTALL}
        host={null}
        onSettings={() => undefined}
      />,
    );
    await stream.end("the container exited (code 0)");

    await press(control(box, CLEAR));

    expect(drawn(box)).toEqual([]);
    for (const tab of ["phoebe:work", "phoebe:research"]) {
      await open(box, tab);
      expect(drawn(box), tab).toEqual([]);
    }
    expect(box.querySelector(".console-ended")?.textContent).toBe("the container exited (code 0)");
  });

  test("a stream refused before a line came says so in the pane, not under it", async () => {
    const stream = streams();
    const box = await mount(
      <ConsoleView
        bridge={{
          ...stream.bridge,
          logs: {
            ...stream.bridge.logs,
            follow: () =>
              Promise.reject(new Error("this deployment keeps no output to show; update it")),
          },
        }}
        install={INSTALL}
        host={null}
        onSettings={() => undefined}
      />,
    );
    expect(box.querySelector(".console-quiet")?.textContent).toBe(
      "this deployment keeps no output to show; update it",
    );
    expect(box.querySelector(".console-refused")).not.toBeNull();
    expect(box.querySelector(".console-ended")).toBeNull();
  });

  test("on the cli tab drops the past runs and keeps what the run says next", async () => {
    const stream = streams(run("run-1", ["pulling the image", "started"]));
    const box = await mount(
      <ConsoleView
        bridge={stream.bridge}
        install={INSTALL}
        host={null}
        channel="cli"
        onSettings={() => undefined}
      />,
    );
    await stream.started(run("run-2", ["stopping"]));
    expect(drawn(box)).toEqual(["pulling the image", "started", "stopping"]);

    await press(control(box, CLEAR));

    expect(drawn(box)).toEqual([]);
    expect(control(box, CLEAR).disabled).toBe(true);
    await stream.said("stopped");
    expect(drawn(box)).toEqual(["stopped"]);
    expect(box.querySelector(".console-cli")?.textContent).toContain("phoebe start");
  });
});
