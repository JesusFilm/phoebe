import { useSyncExternalStore } from "react";

export type PausedUnitItem = {
  questionId: string;
  deploymentId: string;
  deploymentName: string;
  installDir: string;
  tenant: string;
  pipeline: string;
  kind: string;
  targetType: "issue" | "pr";
  targetNumber: number;
  targetTitle: string;
  targetUrl: string;
  question: string;
  context?: string;
  choices: readonly string[];
  allowFreeform: boolean;
  askedAt: string;
  expiresAt: string;
  questionIndex: number;
  maxQuestionsPerUnit: number;
};

export type SessionScope = "operate" | "read";

export type ConflictNotice = {
  questionId: string;
  author: string;
  answeredAt: string;
  answerExcerpt: string;
  commentUrl: string;
};

export type AlertToast = {
  id: string;
  questionId: string;
  deploymentName: string;
  installDir: string;
  tenant: string;
  targetLabel: string;
  question: string;
};

export type ActivityEntry = {
  id: string;
  at: string;
  kind: "answered" | "cancelled" | "conflict";
  summary: string;
};

export type PausedStoreState = {
  items: readonly PausedUnitItem[];
  scope: SessionScope;
  simulateRace: boolean;
  drawerOpen: boolean;
  inboxOpen: boolean;
  focusedQuestionId: string | null;
  conflict: ConflictNotice | null;
  toast: AlertToast | null;
  activity: readonly ActivityEntry[];
  tabJump: { installDir: string; seq: number } | null;
};

export const LOCAL_INSTALL_DIR = "/srv/phoebe-workspace";
export const PROD_INSTALL_DIR = "/srv/prod-box";

function isoOffset(msOffset: number): string {
  return new Date(Date.now() + msOffset).toISOString();
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function seedItems(): PausedUnitItem[] {
  return [
    {
      questionId: "q_wake_empty_body",
      deploymentId: "dep_local_workspace",
      deploymentName: "phoebe-local",
      installDir: LOCAL_INSTALL_DIR,
      tenant: "JesusFilm/phoebe",
      pipeline: "work",
      kind: "issues",
      targetType: "issue",
      targetNumber: 1142,
      targetTitle: "Implement POST /api/wake and phoebe wake host CLI",
      targetUrl: "https://github.com/JesusFilm/phoebe/issues/1142",
      question:
        "When POST /api/wake receives an empty JSON body ({}), should it wake every running pipeline across all tenants or require an explicit tenant field?",
      context: [
        "bootstrap/wake.ts currently mirrors bootstrap/observe.ts.",
        "observe.ts requires `tenant` when more than one tenant declares the observer, while `phoebe wake` from the CLI is convenient with zero flags.",
        "Touching: bootstrap/wake.ts, bootstrap/remote-api.ts, src/contracts/remote-protocol.ts.",
      ].join("\n"),
      choices: [
        "Wake every running pipeline across all tenants",
        "Require tenant when the fleet has multiple tenants",
        "Wake all pipelines only when all: true is passed",
      ],
      allowFreeform: true,
      askedAt: isoOffset(-18 * MINUTE),
      expiresAt: isoOffset(7 * DAY - 18 * MINUTE),
      questionIndex: 1,
      maxQuestionsPerUnit: 3,
    },
    {
      questionId: "q_review_v1_shim",
      deploymentId: "dep_local_workspace",
      deploymentName: "phoebe-local",
      installDir: LOCAL_INSTALL_DIR,
      tenant: "JesusFilm/youtube-studio",
      pipeline: "work",
      kind: "reviews",
      targetType: "pr",
      targetNumber: 418,
      targetTitle: "Migrate transcript export route to v2 payload schema",
      targetUrl: "https://github.com/JesusFilm/youtube-studio/pull/418",
      question:
        "Reviewer @sarah requested removing the v1 response shim before merge. Keep the v1 fallback until the mobile release cuts next week, or remove it now?",
      context: [
        "PR #418 review thread on src/routes/export.ts:84:",
        '  "Can we drop the legacy v1 adapter here so we do not maintain two serializers?"',
        "Tests cover both adapters; removing v1 touches 3 files and breaks clients below v2.4.",
      ].join("\n"),
      choices: [
        "Keep v1 shim until mobile v2.4 ships",
        "Drop v1 shim now and update tests",
      ],
      allowFreeform: false,
      askedAt: isoOffset(-3 * HOUR - 12 * MINUTE),
      expiresAt: isoOffset(7 * DAY - 3 * HOUR),
      questionIndex: 2,
      maxQuestionsPerUnit: 3,
    },
    {
      questionId: "q_research_cf_account",
      deploymentId: "dep_local_workspace",
      deploymentName: "phoebe-local",
      installDir: LOCAL_INSTALL_DIR,
      tenant: "JesusFilm/phoebe",
      pipeline: "research",
      kind: "research",
      targetType: "issue",
      targetNumber: 1149,
      targetTitle: "Benchmark SSE connection limits for outbound GitHub webhook relay",
      targetUrl: "https://github.com/JesusFilm/phoebe/issues/1149",
      question:
        "Which Cloudflare plan tier (Free, Workers Paid, or Enterprise) should the reference webhook relay snippet assume for Durable Object WebSocket hibernation limits?",
      context:
        "Free plan does not include Durable Objects; Workers Paid ($5/mo) supports hibernatable WebSockets with negligible idle cost.",
      choices: [],
      allowFreeform: true,
      askedAt: isoOffset(-5 * MINUTE),
      expiresAt: isoOffset(7 * DAY - 5 * MINUTE),
      questionIndex: 1,
      maxQuestionsPerUnit: 3,
    },
    {
      questionId: "q_core_auth_migration",
      deploymentId: "dep_prod_box",
      deploymentName: "prod-box",
      installDir: PROD_INSTALL_DIR,
      tenant: "JesusFilm/core",
      pipeline: "work",
      kind: "issues",
      targetType: "issue",
      targetNumber: 89,
      targetTitle: "Backfill tenant_id on legacy session rows before adding NOT NULL constraint",
      targetUrl: "https://github.com/JesusFilm/core/issues/89",
      question:
        "Found 14 orphaned session rows with null tenant_id in staging fixtures. How should the migration handle rows whose organization was deleted?",
      context: [
        "This is question 3 of 3 for #89 (final question before converting to phoebe:blocked).",
        "Checkpoint ref: refs/phoebe/paused/work/issues/89 (4 files modified, 2 migrations staged).",
        "Base branch main moved ahead by 2 commits since pause.",
      ].join("\n"),
      choices: [
        "Delete orphaned rows in the pre-constraint migration",
        "Assign them to a sentinel archived tenant",
        "Abort migration and log offending IDs for manual cleanup",
        "Leave column nullable and enforce in application layer",
      ],
      allowFreeform: true,
      askedAt: isoOffset(-(6 * DAY + 21 * HOUR)),
      expiresAt: isoOffset(3 * HOUR),
      questionIndex: 3,
      maxQuestionsPerUnit: 3,
    },
  ];
}

const logListeners = new Set<(installDir: string, line: string) => void>();

export function subscribePrototypeLogs(
  listener: (installDir: string, line: string) => void,
): () => void {
  logListeners.add(listener);
  return () => {
    logListeners.delete(listener);
  };
}

function emitLog(installDir: string, line: string): void {
  for (const listener of logListeners) listener(installDir, line);
}

let state: PausedStoreState = {
  items: seedItems(),
  scope: "operate",
  simulateRace: false,
  drawerOpen: false,
  inboxOpen: false,
  focusedQuestionId: "q_wake_empty_body",
  conflict: null,
  toast: null,
  activity: [],
  tabJump: null,
};

const listeners = new Set<() => void>();

function update(patch: Partial<PausedStoreState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

export function usePausedStore(): PausedStoreState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
  );
}

export function getPausedState(): PausedStoreState {
  return state;
}

export function setSessionScope(scope: SessionScope): void {
  update({ scope });
}

export function setSimulateRace(simulateRace: boolean): void {
  update({ simulateRace, conflict: null });
}

export function setDrawerOpen(drawerOpen: boolean): void {
  update({ drawerOpen, conflict: null });
}

export function setInboxOpen(inboxOpen: boolean): void {
  update({ inboxOpen, conflict: null });
}

export function focusQuestion(questionId: string | null): void {
  update({ focusedQuestionId: questionId, conflict: null });
}

export function requestPausedTab(installDir: string, questionId?: string): void {
  update({
    tabJump: { installDir, seq: (state.tabJump?.seq ?? 0) + 1 },
    ...(questionId === undefined ? {} : { focusedQuestionId: questionId }),
    conflict: null,
  });
}

export function dismissConflict(): void {
  update({ conflict: null });
}

export function dismissToast(): void {
  update({ toast: null });
}

export function answerPausedUnit(questionId: string, answerText: string): { ok: boolean } {
  const item = state.items.find((entry) => entry.questionId === questionId);
  if (item === undefined) return { ok: false };
  if (state.scope !== "operate") return { ok: false };

  const targetLabel = `${item.targetType === "pr" ? "PR " : ""}#${item.targetNumber}`;

  if (state.simulateRace) {
    const remaining = state.items.filter((entry) => entry.questionId !== questionId);
    const conflict: ConflictNotice = {
      questionId,
      author: "mikeallisonJS",
      answeredAt: isoOffset(-12_000),
      answerExcerpt: "Let's wake all running pipelines when the body is empty.",
      commentUrl: `${item.targetUrl}#issuecomment-294018274`,
    };
    emitLog(
      item.installDir,
      `[${item.tenant}:${item.pipeline}] 409 conflict for ${targetLabel} (${questionId}): already answered on GitHub by @${conflict.author}`,
    );
    update({
      items: remaining,
      simulateRace: false,
      conflict,
      focusedQuestionId: remaining[0]?.questionId ?? null,
      activity: [
        {
          id: `act_${Date.now()}`,
          at: new Date().toISOString(),
          kind: "conflict" as const,
          summary: `${item.tenant} ${targetLabel} already answered on GitHub by @${conflict.author}`,
        },
        ...state.activity,
      ].slice(0, 8),
    });
    return { ok: false };
  }

  const remaining = state.items.filter((entry) => entry.questionId !== questionId);
  const nextFocus =
    state.focusedQuestionId === questionId
      ? (remaining[0]?.questionId ?? null)
      : state.focusedQuestionId;
  emitLog(
    item.installDir,
    `[${item.tenant}:${item.pipeline}] answered ${targetLabel} via companion ("${answerText.slice(0, 64)}") -> mirrored audit comment, removed phoebe:paused, woke pipeline`,
  );
  update({
    items: remaining,
    focusedQuestionId: nextFocus,
    conflict: null,
    toast: state.toast?.questionId === questionId ? null : state.toast,
    activity: [
      {
        id: `act_${Date.now()}`,
        at: new Date().toISOString(),
        kind: "answered" as const,
        summary: `Answered ${item.tenant} ${targetLabel} -> woke ${item.pipeline}`,
      },
      ...state.activity,
    ].slice(0, 8),
  });
  return { ok: true };
}

export function cancelPausedUnit(questionId: string): void {
  const item = state.items.find((entry) => entry.questionId === questionId);
  if (item === undefined || state.scope !== "operate") return;
  const targetLabel = `${item.targetType === "pr" ? "PR " : ""}#${item.targetNumber}`;
  const remaining = state.items.filter((entry) => entry.questionId !== questionId);
  const nextFocus =
    state.focusedQuestionId === questionId
      ? (remaining[0]?.questionId ?? null)
      : state.focusedQuestionId;
  emitLog(
    item.installDir,
    `[${item.tenant}:${item.pipeline}] cancelled pause on ${targetLabel} -> dropped refs/phoebe/paused/${item.pipeline}/${item.kind}/${item.targetNumber} and removed phoebe:paused`,
  );
  update({
    items: remaining,
    focusedQuestionId: nextFocus,
    conflict: null,
    toast: state.toast?.questionId === questionId ? null : state.toast,
    activity: [
      {
        id: `act_${Date.now()}`,
        at: new Date().toISOString(),
        kind: "cancelled" as const,
        summary: `Cancelled pause on ${item.tenant} ${targetLabel}`,
      },
      ...state.activity,
    ].slice(0, 8),
  });
}

export function fireSimulatedAlert(): void {
  const existing = state.items[0];
  if (existing !== undefined) {
    update({
      toast: {
        id: `toast_${Date.now()}`,
        questionId: existing.questionId,
        deploymentName: existing.deploymentName,
        installDir: existing.installDir,
        tenant: existing.tenant,
        targetLabel: `${existing.targetType === "pr" ? "PR " : ""}#${existing.targetNumber}`,
        question: existing.question,
      },
    });
    return;
  }
  const fresh: PausedUnitItem = {
    questionId: `q_live_${Date.now().toString(36)}`,
    deploymentId: "dep_local_workspace",
    deploymentName: "phoebe-local",
    installDir: LOCAL_INSTALL_DIR,
    tenant: "JesusFilm/phoebe",
    pipeline: "work",
    kind: "issues",
    targetType: "issue",
    targetNumber: 1158,
    targetTitle: "Add per-run MCP bearer token rotation on resume",
    targetUrl: "https://github.com/JesusFilm/phoebe/issues/1158",
    question:
      "Should a resumed run reuse the previous session's MCP audit log file or start a fresh segment log?",
    context: "Both options keep token isolation intact; a fresh segment log keeps per-segment sizes smaller.",
    choices: ["Fresh segment log per resume", "Append to the original unit log"],
    allowFreeform: true,
    askedAt: new Date().toISOString(),
    expiresAt: isoOffset(7 * DAY),
    questionIndex: 1,
    maxQuestionsPerUnit: 3,
  };
  emitLog(
    fresh.installDir,
    `[${fresh.tenant}:${fresh.pipeline}] paused #${fresh.targetNumber} (ask_human) -> released slot, fired needs-input alert`,
  );
  update({
    items: [fresh],
    focusedQuestionId: fresh.questionId,
    toast: {
      id: `toast_${Date.now()}`,
      questionId: fresh.questionId,
      deploymentName: fresh.deploymentName,
      installDir: fresh.installDir,
      tenant: fresh.tenant,
      targetLabel: `#${fresh.targetNumber}`,
      question: fresh.question,
    },
  });
}

export function clearAllPaused(): void {
  update({
    items: [],
    focusedQuestionId: null,
    conflict: null,
    toast: null,
  });
}

export function resetPausedFixtures(): void {
  const seeded = seedItems();
  update({
    items: seeded,
    scope: "operate",
    simulateRace: false,
    focusedQuestionId: seeded[0]?.questionId ?? null,
    conflict: null,
    toast: null,
    activity: [],
  });
}

export function formatRelativeAge(iso: string): string {
  const diffMs = Math.max(0, Date.now() - Date.parse(iso));
  const mins = Math.floor(diffMs / MINUTE);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function formatTimeLeft(iso: string): { text: string; urgent: boolean } {
  const diffMs = Date.parse(iso) - Date.now();
  if (diffMs <= 0) return { text: "expired", urgent: true };
  const hours = Math.floor(diffMs / HOUR);
  if (hours < 6) return { text: `${Math.max(1, hours)}h left`, urgent: true };
  if (hours < 24) return { text: `${hours}h left`, urgent: false };
  const days = Math.floor(hours / 24);
  return { text: `${days}d ${hours % 24}h left`, urgent: false };
}

export function countForInstall(items: readonly PausedUnitItem[], installDir: string): number {
  return items.filter((item) => item.installDir === installDir).length;
}

export function countForTenant(
  items: readonly PausedUnitItem[],
  installDir: string,
  tenantSlug: string,
): number {
  return items.filter((item) => item.installDir === installDir && item.tenant === tenantSlug)
    .length;
}
