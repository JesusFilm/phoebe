// @vitest-environment jsdom

import { act } from "react";
import type { ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  AlertMessage,
  LocalAlertEvent,
  PausedUnitRow,
  PausedVerbResponse,
} from "phoebe-agent/contracts";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { App } from "./app.tsx";
import { PausedInbox } from "./paused-page.tsx";
import type { PausedDeployment, PausedSource } from "./paused.ts";
import { PAUSED_HREF } from "./route.ts";
import {
  ago,
  bridge,
  cell,
  install,
  localReport,
  NOW,
  pausedRow,
  remote,
  report,
  stored,
} from "./test-fixture.ts";

const roots: Root[] = [];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  for (const root of roots) act(() => root.unmount());
  roots.length = 0;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.location.hash = "";
});

async function mount(element: ReactElement): Promise<HTMLElement> {
  const box = document.createElement("div");
  document.body.append(box);
  const root = createRoot(box);
  roots.push(root);
  await act(async () => root.render(element));
  return box;
}

const HOURS = 3_600_000;

function inHours(hours: number): string {
  return new Date(NOW.getTime() + hours * HOURS).toISOString();
}

const LOCAL: PausedDeployment = {
  key: "local:/repos/phoebe",
  name: "phoebe-local",
  arm: { kind: "local", dir: "/repos/phoebe" },
  waiting: 2,
  askedStamp: "",
  operate: true,
};

const PROD: PausedDeployment = {
  key: "remote:dep_PROD",
  name: "prod-box",
  arm: { kind: "remote", deploymentId: "dep_PROD" },
  waiting: 1,
  askedStamp: "",
  operate: true,
};

const WAKE = pausedRow({
  questionId: "q_wake",
  question: "Should an empty body wake every pipeline?",
  expiresAt: inHours(150),
});

const SHIM = pausedRow({
  questionId: "q_shim",
  tenant: "JesusFilm/youtube-studio",
  kind: "reviews",
  target: {
    type: "pr",
    number: 418,
    title: "Migrate the export route",
    url: "https://github.com/JesusFilm/youtube-studio/pull/418",
  },
  question: "Keep the v1 shim until mobile ships?",
  context: undefined,
  choices: ["Keep it", "Drop it"],
  allowFreeform: false,
  questionIndex: 2,
  expiresAt: inHours(100),
});

const CORE = pausedRow({
  questionId: "q_core",
  tenant: "JesusFilm/core",
  target: {
    type: "issue",
    number: 89,
    title: "Backfill tenant_id",
    url: "https://github.com/JesusFilm/core/issues/89",
  },
  question: "How should the migration handle orphaned rows?",
  questionIndex: 3,
  expiresAt: inHours(3),
});

type Asked = { deployment: string; verb: "answer" | "cancel"; questionId: string; text?: string };

function sources(
  rows: Record<string, PausedUnitRow[]>,
  respond: (verb: "answer" | "cancel", questionId: string) => PausedVerbResponse = (
    verb,
    questionId,
  ) => ({
    outcome: verb === "answer" ? "answered" : "cancelled",
    questionId,
    detail: "done",
  }),
) {
  const asked: Asked[] = [];
  const sourceOf = (deployment: PausedDeployment): PausedSource => ({
    list: () => Promise.resolve({ kind: "list", rows: rows[deployment.key] ?? [] }),
    answer: (questionId, text) => {
      asked.push({ deployment: deployment.key, verb: "answer", questionId, text });
      return Promise.resolve(respond("answer", questionId));
    },
    cancel: (questionId) => {
      asked.push({ deployment: deployment.key, verb: "cancel", questionId });
      return Promise.resolve(respond("cancel", questionId));
    },
  });
  return { asked, sourceOf };
}

function cards(box: HTMLElement): HTMLButtonElement[] {
  return [...box.querySelectorAll<HTMLButtonElement>(".paused-card")];
}

function selectedQuestion(box: HTMLElement): string | null {
  return box.querySelector(".paused-question")?.textContent ?? null;
}

function button(box: HTMLElement, text: string): HTMLButtonElement {
  const found = [...box.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) => candidate.textContent?.trim() === text,
  );
  if (found === undefined) throw new Error(`no button reads ${text}`);
  return found;
}

async function press(key: string, target: EventTarget = document.body): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
}

async function type(textarea: HTMLTextAreaElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      textarea,
      value,
    );
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => element.click());
}

describe("the Needs input inbox", () => {
  test("queues every deployment's units by urgency, with chips that filter by deployment", async () => {
    const { sourceOf } = sources({ [LOCAL.key]: [WAKE, SHIM], [PROD.key]: [CORE] });
    const box = await mount(
      <PausedInbox deployments={[LOCAL, PROD]} sourceOf={sourceOf} now={NOW} />,
    );

    const queue = cards(box);
    expect(queue.map((card) => card.querySelector(".paused-card-target")?.textContent)).toEqual([
      "core #89",
      "youtube-studio PR #418",
      "phoebe #42",
    ]);
    expect(queue[0]?.classList.contains("urgent")).toBe(true);
    expect(queue[1]?.classList.contains("urgent")).toBe(false);
    expect(queue[0]?.querySelector(".paused-tag")?.textContent).toBe("prod-box");
    expect(queue[0]?.textContent).toContain("issues · Q 3/3");
    expect(queue[0]?.textContent).toContain("1 h ago");
    expect(queue[0]?.querySelector(".paused-card-question")?.textContent).toBe(CORE.question);
    expect(selectedQuestion(box)).toBe(CORE.question);

    const chips = [...box.querySelectorAll<HTMLButtonElement>(".paused-chip")];
    expect(chips.map((chip) => chip.textContent)).toEqual([
      "All (3)",
      "phoebe-local (2)",
      "prod-box (1)",
    ]);
    await click(chips[1]!);
    expect(cards(box)).toHaveLength(2);
    expect(selectedQuestion(box)).toBe(SHIM.question);
  });

  test("the context folds, the target links to GitHub, and the question count shows", async () => {
    const { sourceOf } = sources({ [LOCAL.key]: [WAKE] });
    const box = await mount(<PausedInbox deployments={[LOCAL]} sourceOf={sourceOf} now={NOW} />);

    const toggle = button(box, "Agent context");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(box.querySelector(".paused-context")).toBeNull();
    await click(toggle);
    expect(box.querySelector(".paused-context")?.textContent).toBe(WAKE.context);

    const link = box.querySelector<HTMLAnchorElement>(".paused-link")!;
    expect(link.href).toBe("https://github.com/JesusFilm/phoebe/issues/42");
    expect(link.target).toBe("_blank");
    expect(box.querySelector(".paused-qcount")?.textContent).toBe("Q 1/3");
  });

  test("a number key picks a choice, except while typing, and the answer advances the queue", async () => {
    const { asked, sourceOf } = sources({ [LOCAL.key]: [WAKE], [PROD.key]: [CORE] });
    const box = await mount(
      <PausedInbox deployments={[LOCAL, PROD]} sourceOf={sourceOf} now={NOW} />,
    );
    expect(selectedQuestion(box)).toBe(CORE.question);

    const textarea = box.querySelector<HTMLTextAreaElement>("textarea")!;
    await press("1", textarea);
    expect(box.querySelector('[role="radio"][aria-checked="true"]')).toBeNull();

    await press("2");
    const checked = box.querySelector('[role="radio"][aria-checked="true"]');
    expect(checked?.textContent).toBe("2Require a tenant");
    await press("9");
    expect(box.querySelector('[role="radio"][aria-checked="true"]')).toBe(checked);

    await click(button(box, "Answer and resume"));
    expect(asked).toEqual([
      { deployment: PROD.key, verb: "answer", questionId: "q_core", text: "2" },
    ]);
    expect(cards(box)).toHaveLength(1);
    expect(selectedQuestion(box)).toBe(WAKE.question);
  });

  test("Ctrl+Enter or Cmd+Enter in the box sends the operator's own answer", async () => {
    const { asked, sourceOf } = sources({ [LOCAL.key]: [WAKE] });
    const box = await mount(<PausedInbox deployments={[LOCAL]} sourceOf={sourceOf} now={NOW} />);
    const textarea = box.querySelector<HTMLTextAreaElement>("textarea")!;

    await type(textarea, "Only wake the named tenant");
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }),
      );
    });

    expect(asked).toEqual([
      {
        deployment: LOCAL.key,
        verb: "answer",
        questionId: "q_wake",
        text: "Only wake the named tenant",
      },
    ]);
  });

  test("a question that takes only its choices has no box, and says so", async () => {
    const { sourceOf } = sources({ [LOCAL.key]: [SHIM] });
    const box = await mount(<PausedInbox deployments={[LOCAL]} sourceOf={sourceOf} now={NOW} />);

    expect(box.querySelector("textarea")).toBeNull();
    expect(box.querySelector(".paused-choice-only")?.textContent).toContain(
      "takes one of its choices",
    );
    expect(button(box, "Answer and resume").disabled).toBe(true);
  });

  test("cancelling takes a second click to confirm, then drops the card", async () => {
    const { asked, sourceOf } = sources({ [LOCAL.key]: [WAKE] });
    const box = await mount(<PausedInbox deployments={[LOCAL]} sourceOf={sourceOf} now={NOW} />);

    await click(button(box, "Cancel pause"));
    expect(asked).toEqual([]);
    await click(button(box, "Keep waiting"));
    expect(box.textContent).not.toContain("Confirm cancel");

    await click(button(box, "Cancel pause"));
    await click(button(box, "Confirm cancel"));
    expect(asked).toEqual([{ deployment: LOCAL.key, verb: "cancel", questionId: "q_wake" }]);
    expect(cards(box)).toHaveLength(0);
    expect(box.textContent).toContain("All caught up");
  });

  test("a read-only pairing may look and follow the link, but not answer or cancel", async () => {
    const reader: PausedDeployment = { ...PROD, operate: false };
    const { asked, sourceOf } = sources({ [reader.key]: [CORE] });
    const box = await mount(<PausedInbox deployments={[reader]} sourceOf={sourceOf} now={NOW} />);

    expect(box.querySelector(".paused-readonly")?.textContent).toContain("read scope");
    expect(button(box, "Answer and resume").disabled).toBe(true);
    expect(button(box, "Cancel pause").disabled).toBe(true);
    expect(box.querySelector<HTMLTextAreaElement>("textarea")?.disabled).toBe(true);
    for (const choice of box.querySelectorAll<HTMLButtonElement>('[role="radio"]')) {
      expect(choice.disabled).toBe(true);
    }
    await press("1");
    expect(box.querySelector('[role="radio"][aria-checked="true"]')).toBeNull();
    expect(box.querySelector<HTMLAnchorElement>(".paused-link")?.href).toBe(CORE.target!.url);
    expect(asked).toEqual([]);
  });

  test("a 409 drops the card and names the reply on GitHub that won", async () => {
    const winner = {
      commentId: 9,
      url: "https://github.com/JesusFilm/core/issues/89#issuecomment-9",
      author: "octocat",
      createdAt: ago(120),
      body: "Delete them in the pre-constraint migration.",
    };
    const { sourceOf } = sources({ [PROD.key]: [CORE], [LOCAL.key]: [WAKE] }, (_verb, id) => ({
      outcome: "conflict",
      questionId: id,
      detail: "already answered on GitHub",
      winner,
    }));
    const box = await mount(
      <PausedInbox deployments={[LOCAL, PROD]} sourceOf={sourceOf} now={NOW} />,
    );

    await press("1");
    await click(button(box, "Answer and resume"));

    const banner = box.querySelector<HTMLElement>(".paused-conflict")!;
    expect(banner.textContent).toContain("JesusFilm/core #89 was already answered");
    expect(banner.textContent).toContain("@octocat replied on GitHub 2 min ago");
    expect(banner.querySelector("a")?.href).toBe(winner.url);
    expect(cards(box)).toHaveLength(1);
    expect(selectedQuestion(box)).toBe(WAKE.question);

    await click(box.querySelector<HTMLButtonElement>('[aria-label="Dismiss"]')!);
    expect(box.querySelector(".paused-conflict")).toBeNull();
  });

  test("an unavailable pipeline keeps the card and says why", async () => {
    const { sourceOf } = sources({ [LOCAL.key]: [WAKE] }, (_verb, id) => ({
      outcome: "unavailable",
      questionId: id,
      detail: "the pipeline that owns this unit is not running",
    }));
    const box = await mount(<PausedInbox deployments={[LOCAL]} sourceOf={sourceOf} now={NOW} />);

    await press("1");
    await click(button(box, "Answer and resume"));

    expect(cards(box)).toHaveLength(1);
    expect(box.querySelector('.paused-detail [role="alert"]')?.textContent).toBe(
      "the pipeline that owns this unit is not running",
    );
  });

  test("another unit pausing as one is answered re-lists, though the count did not move", async () => {
    const rows: Record<string, PausedUnitRow[]> = { [LOCAL.key]: [WAKE] };
    const { sourceOf } = sources(rows);
    const one = { ...LOCAL, waiting: 1, askedStamp: "a" };
    const box = await mount(<PausedInbox deployments={[one]} sourceOf={sourceOf} now={NOW} />);
    expect(selectedQuestion(box)).toBe(WAKE.question);

    rows[LOCAL.key] = [SHIM];
    await act(async () =>
      roots
        .at(-1)!
        .render(
          <PausedInbox deployments={[{ ...one, askedStamp: "b" }]} sourceOf={sourceOf} now={NOW} />,
        ),
    );
    expect(cards(box)).toHaveLength(1);
    expect(selectedQuestion(box)).toBe(SHIM.question);
  });

  test("a focus ask waits for its own deployment's list, then lands once", async () => {
    let releaseLocal: () => void = () => undefined;
    const localListed = new Promise<void>((resolve) => {
      releaseLocal = resolve;
    });
    const fresh = pausedRow({ questionId: "q_fresh", question: "Fresh?", askedAt: ago(30) });
    const sourceOf = (deployment: PausedDeployment): PausedSource => ({
      list: async () => {
        if (deployment.key === LOCAL.key) await localListed;
        return { kind: "list", rows: deployment.key === LOCAL.key ? [WAKE, fresh] : [CORE] };
      },
      answer: () => Promise.reject(new Error("not in this test")),
      cancel: () => Promise.reject(new Error("not in this test")),
    });
    const focused = vi.fn();
    const box = await mount(
      <PausedInbox
        deployments={[LOCAL, PROD]}
        sourceOf={sourceOf}
        now={NOW}
        focus={{ seq: 1, hint: { deployment: LOCAL.key, pipeline: null, since: fresh.askedAt } }}
        onFocused={focused}
      />,
    );
    expect(cards(box)).toHaveLength(1);
    expect(focused).not.toHaveBeenCalled();

    await act(async () => releaseLocal());
    expect(selectedQuestion(box)).toBe("Fresh?");
    expect(focused).toHaveBeenCalledTimes(1);
  });

  test("an answer that lands after the operator moved on leaves their card selected", async () => {
    let settle: (response: PausedVerbResponse) => void = () => undefined;
    const sourceOf = (deployment: PausedDeployment): PausedSource => ({
      list: () =>
        Promise.resolve({ kind: "list", rows: deployment.key === LOCAL.key ? [WAKE] : [CORE] }),
      answer: () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
      cancel: () => Promise.reject(new Error("not in this test")),
    });
    const box = await mount(
      <PausedInbox deployments={[LOCAL, PROD]} sourceOf={sourceOf} now={NOW} />,
    );
    expect(selectedQuestion(box)).toBe(CORE.question);

    await press("1");
    await click(button(box, "Answer and resume"));
    expect(button(box, "Sending…").disabled).toBe(true);

    await click(cards(box)[1]!);
    expect(selectedQuestion(box)).toBe(WAKE.question);
    await click(cards(box)[0]!);
    expect(button(box, "Sending…").disabled).toBe(true);
    await click(cards(box)[1]!);

    await act(async () => settle({ outcome: "answered", questionId: "q_core", detail: "done" }));
    expect(cards(box)).toHaveLength(1);
    expect(selectedQuestion(box)).toBe(WAKE.question);
  });

  test("with nothing waiting anywhere, it is caught up", async () => {
    const { sourceOf } = sources({});
    const box = await mount(
      <PausedInbox
        deployments={[
          { ...LOCAL, waiting: 0 },
          { ...PROD, waiting: 0 },
        ]}
        sourceOf={sourceOf}
        now={NOW}
      />,
    );

    expect(box.textContent).toContain("All caught up");
    expect(box.querySelector(".paused-chips")).toBeNull();
  });
});

function withPaused(count: number, newestAskedAt: string | null = ago(60)) {
  return report({
    fleet: {
      tenants: [],
      cells: [
        cell({
          id: "/repos/phoebe#work",
          pipeline: "work",
          paused: { count, oldestAskedAt: newestAskedAt, newestAskedAt },
        }),
      ],
      updatedAt: ago(10),
    },
  });
}

describe("the rail button and the notification", () => {
  beforeEach(() => {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
  });

  test("the footer button counts every deployment's waiting units and opens the inbox", async () => {
    const companion = bridge({
      installs: [install({ dir: "/repos/phoebe", name: "phoebe-local" })],
      reports: [localReport({ install: "/repos/phoebe", report: stored(withPaused(2)) })],
      remotes: [
        remote({ deploymentId: "dep_PROD", name: "prod-box", lastReport: stored(withPaused(1)) }),
      ],
      paused: { "/repos/phoebe": [WAKE, SHIM] },
      remoteRequest: () => Promise.resolve({ status: 200, body: { paused: [CORE] } }),
    });
    const box = await mount(<App surface="companion" bridge={companion} />);

    const foot = box.querySelector(".rail-foot")!;
    expect(foot.querySelector('[aria-label="Settings"]')).not.toBeNull();
    expect(foot.querySelector('[aria-label="Stats"]')).not.toBeNull();
    const needs = foot.querySelector<HTMLButtonElement>(".rail-paused")!;
    expect(needs.getAttribute("aria-label")).toBe("Needs input: 3 waiting");
    expect(needs.querySelector(".paused-badge")?.textContent).toBe("3");

    await click(needs);
    expect(window.location.hash).toBe(PAUSED_HREF);
    await act(async () => window.dispatchEvent(new HashChangeEvent("hashchange")));

    expect(box.querySelector(".crumb.current")?.textContent).toBe("Needs input");
    expect(cards(box)).toHaveLength(3);
    expect(needs.getAttribute("aria-current")).toBe("page");
  });

  test("with nothing waiting, the button carries no badge", async () => {
    const companion = bridge({
      installs: [install({ dir: "/repos/phoebe" })],
      reports: [localReport({ install: "/repos/phoebe", report: stored(withPaused(0, null)) })],
    });
    const box = await mount(<App surface="companion" bridge={companion} />);

    const needs = box.querySelector<HTMLButtonElement>(".rail-paused")!;
    expect(needs.getAttribute("aria-label")).toBe("Needs input");
    expect(needs.querySelector(".paused-badge")).toBeNull();
  });

  test("clicking a needs-input notification opens the inbox on the question it is about", async () => {
    const opened: { onclick: ((event: Event) => unknown) | null }[] = [];
    class Recorded {
      static requestPermission = (): Promise<string> => Promise.resolve("granted");
      onclick: ((event: Event) => unknown) | null = null;
      constructor() {
        opened.push(this);
      }
    }
    vi.stubGlobal("Notification", Recorded);
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    vi.spyOn(globalThis, "focus").mockImplementation(() => undefined);

    const urgent = pausedRow({ questionId: "q_urgent", askedAt: ago(7200), expiresAt: inHours(2) });
    const fresh = pausedRow({
      questionId: "q_fresh",
      question: "Which log should a resumed run append to?",
      askedAt: ago(30),
      expiresAt: inHours(160),
    });
    const listeners: ((event: LocalAlertEvent) => void)[] = [];
    const base = bridge({
      installs: [install({ dir: "/repos/phoebe", name: "phoebe-local" })],
      reports: [
        localReport({ install: "/repos/phoebe", report: stored(withPaused(2, fresh.askedAt)) }),
      ],
      paused: { "/repos/phoebe": [urgent, fresh] },
    });
    const companion = {
      ...base,
      installs: {
        ...base.installs,
        alerts: (onAlert: (event: LocalAlertEvent) => void) => {
          listeners.push(onAlert);
          return () => undefined;
        },
      },
    };
    const box = await mount(<App surface="companion" bridge={companion} />);

    const alert: AlertMessage = {
      schema: 1,
      kind: "alert",
      condition: "needs-input",
      state: "raised",
      deployment: { name: "phoebe-local", keyFingerprint: "/repos/phoebe" },
      pipeline: "/repos/phoebe/work",
      since: fresh.askedAt,
      detail: "2 units wait for an answer",
      text: "phoebe-local: needs input (2 units wait for an answer)",
      url: "https://companion.invalid/#/d/%2Frepos%2Fphoebe",
    };
    await act(async () => {
      for (const onAlert of listeners) {
        onAlert({ type: "alert", install: "/repos/phoebe", at: alert.since, alert });
      }
    });
    expect(opened).toHaveLength(1);

    await act(async () => {
      opened[0]!.onclick?.(new Event("click"));
    });
    await act(async () => window.dispatchEvent(new HashChangeEvent("hashchange")));

    expect(window.location.hash).toBe(PAUSED_HREF);
    expect(globalThis.focus).toHaveBeenCalled();
    expect(cards(box)).toHaveLength(2);
    expect(cards(box)[0]?.getAttribute("aria-current")).toBeNull();
    expect(cards(box)[1]?.getAttribute("aria-current")).toBe("true");
    expect(selectedQuestion(box)).toBe(fresh.question);
  });
});
