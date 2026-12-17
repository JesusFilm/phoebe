import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  ExternalLink,
  Inbox,
  Lock,
  MessageSquareMore,
  Send,
  X,
} from "lucide-react";
import {
  answerPausedUnit,
  cancelPausedUnit,
  countForInstall,
  countForTenant,
  dismissConflict,
  dismissToast,
  focusQuestion,
  formatRelativeAge,
  formatTimeLeft,
  requestPausedTab,
  setDrawerOpen,
  setInboxOpen,
  usePausedStore,
  type ConflictNotice,
  type PausedUnitItem,
  type SessionScope,
} from "./data.ts";
import { usePausedVariant } from "./switcher.tsx";

function targetLabel(item: PausedUnitItem): string {
  return `${item.targetType === "pr" ? "PR " : ""}#${item.targetNumber}`;
}

function ConflictBanner({ conflict }: { conflict: ConflictNotice | null }) {
  if (conflict === null) return null;
  return (
    <div className="pq-conflict" role="status">
      <div className="pq-conflict-head">
        <AlertTriangle size={15} aria-hidden="true" />
        <strong>409 Conflict: already answered on GitHub</strong>
        <button type="button" className="pq-icon-btn" onClick={dismissConflict} aria-label="Dismiss">
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      <p>
        <strong>@{conflict.author}</strong> replied {formatRelativeAge(conflict.answeredAt)}:{" "}
        <span className="pq-quote">&ldquo;{conflict.answerExcerpt}&rdquo;</span>
      </p>
      <p className="pq-conflict-foot">
        The pipeline already woke with their answer and dropped this question.{" "}
        <a href={conflict.commentUrl} target="_blank" rel="noreferrer">
          View GitHub comment <ExternalLink size={11} aria-hidden="true" />
        </a>
      </p>
    </div>
  );
}

function ReadOnlyBanner({ scope }: { scope: SessionScope }) {
  if (scope === "operate") return null;
  return (
    <div className="pq-readonly" role="status">
      <Lock size={14} aria-hidden="true" />
      <span>
        Paired with <code>read</code> scope. You can inspect waiting units, but answering or
        cancelling requires an <code>operate</code> session or replying on GitHub.
      </span>
    </div>
  );
}

function AnswerControls({
  item,
  scope,
  compact = false,
  enableNumberKeys = false,
}: {
  item: PausedUnitItem;
  scope: SessionScope;
  compact?: boolean;
  enableNumberKeys?: boolean;
}) {
  const [selectedChoice, setSelectedChoice] = useState<string | null>(null);
  const [freeform, setFreeform] = useState("");
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [contextOpen, setContextOpen] = useState(!compact);

  useEffect(() => {
    setSelectedChoice(null);
    setFreeform("");
    setConfirmCancel(false);
    setContextOpen(!compact);
  }, [item.questionId, compact]);

  const readOnly = scope !== "operate";
  const hasFreeformText = freeform.trim().length > 0;
  const effectiveAnswer = hasFreeformText ? freeform.trim() : (selectedChoice ?? "");
  const canSubmit = !readOnly && effectiveAnswer.length > 0;

  useEffect(() => {
    if (!enableNumberKeys || readOnly || item.choices.length === 0) return;
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      if (
        target !== null &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      const digit = Number(event.key);
      if (digit >= 1 && digit <= item.choices.length) {
        const picked = item.choices[digit - 1];
        if (picked !== undefined) setSelectedChoice(picked);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enableNumberKeys, readOnly, item.choices]);

  const submit = (): void => {
    if (!canSubmit) return;
    answerPausedUnit(item.questionId, effectiveAnswer);
  };

  return (
    <div className="pq-controls">
      {item.context === undefined ? null : (
        <div className="pq-context">
          <button
            type="button"
            className="pq-context-toggle"
            aria-expanded={contextOpen}
            onClick={() => setContextOpen((open) => !open)}
          >
            {contextOpen ? (
              <ChevronDown size={14} aria-hidden="true" />
            ) : (
              <ChevronRight size={14} aria-hidden="true" />
            )}
            <span>Agent context</span>
          </button>
          {contextOpen ? <pre className="pq-context-body mono">{item.context}</pre> : null}
        </div>
      )}

      {item.choices.length > 0 ? (
        <div className="pq-choices" role="radiogroup" aria-label="Suggested choices">
          {item.choices.map((choice, index) => {
            const active = selectedChoice === choice && !hasFreeformText;
            return (
              <button
                key={choice}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={readOnly}
                className={`pq-choice${active ? " selected" : ""}`}
                onClick={() => {
                  setSelectedChoice(choice);
                  setFreeform("");
                }}
              >
                {enableNumberKeys ? <kbd className="pq-kbd">{index + 1}</kbd> : null}
                <span>{choice}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      {item.allowFreeform ? (
        <div className="pq-freeform">
          <textarea
            rows={compact ? 2 : 3}
            disabled={readOnly}
            value={freeform}
            placeholder={
              item.choices.length > 0
                ? "Or type a custom answer... (Ctrl+Enter to send)"
                : "Type your answer for the agent... (Ctrl+Enter to send)"
            }
            onChange={(event) => {
              setFreeform(event.target.value);
              if (event.target.value.trim().length > 0) setSelectedChoice(null);
            }}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                event.preventDefault();
                submit();
              }
            }}
          />
        </div>
      ) : (
        <p className="pq-choice-only muted">
          Freeform replies are disabled for this question. Pick one of the choices above or reply on
          GitHub.
        </p>
      )}

      <div className="pq-actions">
        <button
          type="button"
          className="pq-submit"
          disabled={!canSubmit}
          onClick={submit}
          title={readOnly ? "Needs operate scope" : "Send answer and wake pipeline"}
        >
          <Send size={13} aria-hidden="true" />
          <span>Answer and resume</span>
        </button>

        {confirmCancel ? (
          <div className="pq-cancel-confirm">
            <span className="muted">Drop checkpoint &amp; remove phoebe:paused?</span>
            <button
              type="button"
              className="pq-danger"
              disabled={readOnly}
              onClick={() => cancelPausedUnit(item.questionId)}
            >
              Confirm cancel
            </button>
            <button type="button" onClick={() => setConfirmCancel(false)}>
              Keep waiting
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="pq-cancel-btn"
            disabled={readOnly}
            onClick={() => setConfirmCancel(true)}
          >
            Cancel pause
          </button>
        )}
      </div>
    </div>
  );
}

function UnitMetaRow({ item }: { item: PausedUnitItem }) {
  const expiry = formatTimeLeft(item.expiresAt);
  return (
    <div className="pq-meta">
      <span className="pq-chip mono">{item.tenant}</span>
      <span className="pq-chip">{item.pipeline}</span>
      <span className="pq-chip">{item.kind}</span>
      <a className="pq-link mono" href={item.targetUrl} target="_blank" rel="noreferrer">
        {targetLabel(item)} <ExternalLink size={11} aria-hidden="true" />
      </a>
      <span className="pq-qcount">
        Q {item.questionIndex}/{item.maxQuestionsPerUnit}
      </span>
      <span className={`pq-expiry${expiry.urgent ? " urgent" : ""}`}>
        <Clock size={11} aria-hidden="true" />
        {expiry.text}
      </span>
    </div>
  );
}

/** Variant A: top-level rail item that opens the cross-fleet decision inbox. */
export function RailInboxEntry({ onOpen }: { onOpen: () => void }) {
  const variant = usePausedVariant();
  const store = usePausedStore();
  if (variant !== "A") return null;
  const count = store.items.length;
  return (
    <div className="pq-rail-top">
      <button
        type="button"
        className={`pq-rail-inbox${store.inboxOpen ? " current" : ""}${count > 0 ? " has-items" : ""}`}
        aria-current={store.inboxOpen ? "page" : undefined}
        onClick={() => {
          setInboxOpen(true);
          onOpen();
        }}
      >
        <Inbox size={15} aria-hidden="true" />
        <span className="pq-rail-inbox-label">Needs input</span>
        {count > 0 ? <span className="pq-badge amber">{count}</span> : null}
      </button>
    </div>
  );
}

/** Variant A: full-pane cross-fleet master-detail decision inbox. */
export function VariantACrossFleetInbox() {
  const store = usePausedStore();
  const [filterDeployment, setFilterDeployment] = useState<string>("all");

  const deployments = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of store.items) {
      map.set(item.deploymentName, (map.get(item.deploymentName) ?? 0) + 1);
    }
    return [...map.entries()];
  }, [store.items]);

  const visible = useMemo(() => {
    const sorted = [...store.items].sort(
      (a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt),
    );
    return filterDeployment === "all"
      ? sorted
      : sorted.filter((item) => item.deploymentName === filterDeployment);
  }, [store.items, filterDeployment]);

  const selected =
    visible.find((item) => item.questionId === store.focusedQuestionId) ?? visible[0] ?? null;

  return (
    <main className="main pq-inbox-shell">
      <div className="pq-inbox-header">
        <div>
          <h1>Needs input</h1>
          <p className="muted">
            Cross-fleet decision queue. Press <kbd className="pq-kbd">1</kbd>–
            <kbd className="pq-kbd">5</kbd> to pick a choice and{" "}
            <kbd className="pq-kbd">Ctrl+Enter</kbd> to resume the unit.
          </p>
        </div>
        <div className="pq-filter-bar" role="group" aria-label="Filter by deployment">
          <button
            type="button"
            className={`pq-filter-chip${filterDeployment === "all" ? " active" : ""}`}
            onClick={() => setFilterDeployment("all")}
          >
            All ({store.items.length})
          </button>
          {deployments.map(([name, count]) => (
            <button
              key={name}
              type="button"
              className={`pq-filter-chip${filterDeployment === name ? " active" : ""}`}
              onClick={() => setFilterDeployment(name)}
            >
              {name} ({count})
            </button>
          ))}
        </div>
      </div>

      <ReadOnlyBanner scope={store.scope} />
      <ConflictBanner conflict={store.conflict} />

      {visible.length === 0 ? (
        <div className="pq-empty">
          <CheckCircle2 size={28} aria-hidden="true" />
          <h2>All caught up</h2>
          <p className="muted">
            No units are waiting for human input across your paired deployments.
          </p>
          {store.activity.length > 0 ? (
            <ul className="pq-activity-list">
              {store.activity.slice(0, 4).map((entry) => (
                <li key={entry.id} className="mono">
                  {entry.summary}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : (
        <div className="pq-split">
          <aside className="pq-list" aria-label="Paused units">
            {visible.map((item) => {
              const expiry = formatTimeLeft(item.expiresAt);
              const isSelected = selected?.questionId === item.questionId;
              return (
                <button
                  key={item.questionId}
                  type="button"
                  className={`pq-list-row${isSelected ? " selected" : ""}${expiry.urgent ? " urgent" : ""}`}
                  onClick={() => focusQuestion(item.questionId)}
                >
                  <div className="pq-list-row-top">
                    <span className="pq-dep-tag">{item.deploymentName}</span>
                    <span className="mono pq-list-target">
                      {item.tenant.split("/")[1] ?? item.tenant} {targetLabel(item)}
                    </span>
                    <span className={`pq-expiry-mini${expiry.urgent ? " urgent" : ""}`}>
                      {expiry.text}
                    </span>
                  </div>
                  <div className="pq-list-question">{item.question}</div>
                  <div className="pq-list-row-foot muted">
                    <span>
                      {item.kind} · Q {item.questionIndex}/{item.maxQuestionsPerUnit}
                    </span>
                    <span>{formatRelativeAge(item.askedAt)}</span>
                  </div>
                </button>
              );
            })}
          </aside>

          {selected === null ? null : (
            <section className="pq-detail" aria-label="Selected paused unit">
              <div className="pq-detail-head">
                <div className="pq-detail-eyebrow">
                  <span className="pq-dep-tag">{selected.deploymentName}</span>
                  <span className="muted">Asked {formatRelativeAge(selected.askedAt)}</span>
                </div>
                <h2>{selected.targetTitle}</h2>
                <UnitMetaRow item={selected} />
              </div>

              <div className="pq-question-box">{selected.question}</div>

              <AnswerControls item={selected} scope={store.scope} enableNumberKeys />

              {store.activity.length > 0 ? (
                <div className="pq-recent-strip">
                  <span className="muted">Recent</span>
                  <span className="mono">{store.activity[0]?.summary}</span>
                </div>
              ) : null}
            </section>
          )}
        </div>
      )}
    </main>
  );
}

/** Variant B: inline amber waiting badge on a deployment row in the rail. */
export function RailDeploymentPausedBadge({
  installDir,
  onJump,
}: {
  installDir: string;
  onJump: () => void;
}) {
  const variant = usePausedVariant();
  const store = usePausedStore();
  if (variant !== "B") return null;
  const count = countForInstall(store.items, installDir);
  if (count === 0) return null;
  return (
    <span
      role="button"
      tabIndex={0}
      className="pq-rail-inline-badge"
      title={`${count} paused ${count === 1 ? "unit" : "units"} waiting for input`}
      onClick={(event) => {
        event.stopPropagation();
        requestPausedTab(installDir);
        onJump();
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          event.stopPropagation();
          requestPausedTab(installDir);
          onJump();
        }
      }}
    >
      <MessageSquareMore size={11} aria-hidden="true" />
      {count} waiting
    </span>
  );
}

/** Variant B: inline count pill on a workspace child tenant row in the rail. */
export function RailTenantPausedBadge({
  installDir,
  tenantSlug,
}: {
  installDir: string;
  tenantSlug: string | null;
}) {
  const variant = usePausedVariant();
  const store = usePausedStore();
  if (variant !== "B" || tenantSlug === null) return null;
  const count = countForTenant(store.items, installDir, tenantSlug);
  if (count === 0) return null;
  return <span className="pq-badge amber mini">{count}</span>;
}

/** Variant B: footer rollup indicator when deployments have waiting units. */
export function RailFootPausedBadge({
  onJumpInstall,
}: {
  onJumpInstall?: (installDir: string) => void;
}) {
  const variant = usePausedVariant();
  const store = usePausedStore();
  if (variant !== "B" || store.items.length === 0) return null;
  const first = store.items[0];
  return (
    <button
      type="button"
      className="pq-foot-pill"
      title={`${store.items.length} units waiting across deployments`}
      onClick={() => {
        if (first === undefined) return;
        requestPausedTab(first.installDir, first.questionId);
        onJumpInstall?.(first.installDir);
      }}
    >
      <MessageSquareMore size={13} aria-hidden="true" />
      <span>{store.items.length}</span>
    </button>
  );
}

/** Variant B: compact attention banner mounted at the top of a deployment's Overview tab. */
export function OverviewPausedBanner({
  installDir,
  onOpenPausedTab,
}: {
  installDir: string;
  onOpenPausedTab: () => void;
}) {
  const variant = usePausedVariant();
  const store = usePausedStore();
  if (variant !== "B") return null;
  const matching = store.items.filter((item) => item.installDir === installDir);
  if (matching.length === 0) return null;
  const oldest = [...matching].sort((a, b) => Date.parse(a.askedAt) - Date.parse(b.askedAt))[0];
  if (oldest === undefined) return null;
  return (
    <section className="pq-overview-banner" aria-label="Units waiting on you">
      <div className="pq-overview-banner-body">
        <div className="pq-overview-banner-title">
          <MessageSquareMore size={15} aria-hidden="true" />
          <strong>
            {matching.length} {matching.length === 1 ? "unit" : "units"} waiting on you
          </strong>
          <span className="muted">
            oldest asked {formatRelativeAge(oldest.askedAt)} on {oldest.tenant}{" "}
            {targetLabel(oldest)}
          </span>
        </div>
        <p className="pq-overview-banner-preview">{oldest.question}</p>
      </div>
      <button
        type="button"
        className="pq-submit"
        onClick={() => {
          focusQuestion(oldest.questionId);
          onOpenPausedTab();
        }}
      >
        Answer now
      </button>
    </section>
  );
}

/** Variant B: in-deployment `paused` tab showing stacked decision cards grouped by tenant/pipeline. */
export function VariantBDeploymentPausedTab({ installDir }: { installDir: string }) {
  const store = usePausedStore();
  const items = useMemo(
    () => store.items.filter((item) => item.installDir === installDir),
    [store.items, installDir],
  );
  const otherCount = store.items.length - items.length;

  const grouped = useMemo(() => {
    const groups = new Map<string, PausedUnitItem[]>();
    for (const item of items) {
      const key = `${item.tenant} · ${item.pipeline}`;
      const list = groups.get(key) ?? [];
      list.push(item);
      groups.set(key, list);
    }
    return [...groups.entries()];
  }, [items]);

  return (
    <section className="pq-tab-body" aria-label="Paused units">
      <div className="pq-tab-head">
        <h2>Paused units</h2>
        {otherCount > 0 ? (
          <span className="muted">
            {otherCount} more waiting on another deployment
          </span>
        ) : null}
      </div>

      <ReadOnlyBanner scope={store.scope} />
      <ConflictBanner conflict={store.conflict} />

      {items.length === 0 ? (
        <div className="pq-empty">
          <CheckCircle2 size={24} aria-hidden="true" />
          <h3>Nothing waiting in this deployment</h3>
          <p className="muted">
            Units that call <code>ask_human</code> will appear here and on GitHub with{" "}
            <code>phoebe:paused</code>.
          </p>
        </div>
      ) : (
        grouped.map(([groupLabel, groupItems]) => (
          <div key={groupLabel} className="pq-group">
            <h3 className="pq-group-heading mono">{groupLabel}</h3>
            <div className="pq-card-stack">
              {groupItems.map((item) => {
                const focused = store.focusedQuestionId === item.questionId;
                return (
                  <article
                    key={item.questionId}
                    className={`pq-card${focused ? " focused" : ""}`}
                  >
                    <header className="pq-card-head">
                      <div>
                        <div className="pq-card-title">{item.targetTitle}</div>
                        <UnitMetaRow item={item} />
                      </div>
                      <span className="muted pq-card-age">{formatRelativeAge(item.askedAt)}</span>
                    </header>
                    <div className="pq-question-box">{item.question}</div>
                    <AnswerControls item={item} scope={store.scope} compact />
                  </article>
                );
              })}
            </div>
          </div>
        ))
      )}
    </section>
  );
}

/** Variant C: persistent right-edge pill in `.pane-route` that toggles the command drawer. */
export function RouteLinePausedPill() {
  const variant = usePausedVariant();
  const store = usePausedStore();
  if (variant !== "C") return null;
  const count = store.items.length;
  const urgent = store.items.some((item) => formatTimeLeft(item.expiresAt).urgent);
  return (
    <button
      type="button"
      className={`pq-route-pill${count > 0 ? " has-items" : ""}${urgent ? " urgent" : ""}${store.drawerOpen ? " open" : ""}`}
      onClick={() => setDrawerOpen(!store.drawerOpen)}
      aria-expanded={store.drawerOpen}
    >
      <span className="pq-route-dot" aria-hidden="true" />
      <span>{count === 0 ? "0 waiting" : `${count} waiting`}</span>
    </button>
  );
}

/** Variant C: slide-over right-hand command drawer layered over any current console view. */
export function VariantCCommandDrawer() {
  const variant = usePausedVariant();
  const store = usePausedStore();
  const [listMode, setListMode] = useState(false);

  if (variant !== "C" || !store.drawerOpen) return null;

  const sorted = [...store.items].sort(
    (a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt),
  );
  const currentIndex = Math.max(
    0,
    sorted.findIndex((item) => item.questionId === store.focusedQuestionId),
  );
  const current = sorted[currentIndex] ?? sorted[0] ?? null;

  const stepItem = (delta: number): void => {
    if (sorted.length === 0) return;
    const next = sorted[(currentIndex + delta + sorted.length) % sorted.length];
    if (next !== undefined) focusQuestion(next.questionId);
  };

  return (
    <aside className="pq-drawer" aria-label="Paused unit decision drawer">
      <header className="pq-drawer-head">
        <div className="pq-drawer-title">
          <MessageSquareMore size={15} aria-hidden="true" />
          <strong>Decision queue</strong>
          <span className="pq-badge amber">{sorted.length}</span>
        </div>
        <div className="pq-drawer-head-actions">
          {sorted.length > 1 ? (
            <button
              type="button"
              className="pq-drawer-mode"
              onClick={() => setListMode((mode) => !mode)}
            >
              {listMode ? "Step 1 by 1" : "List all"}
            </button>
          ) : null}
          <button
            type="button"
            className="pq-icon-btn"
            aria-label="Close drawer"
            onClick={() => setDrawerOpen(false)}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="pq-drawer-body">
        <ReadOnlyBanner scope={store.scope} />
        <ConflictBanner conflict={store.conflict} />

        {sorted.length === 0 ? (
          <div className="pq-empty">
            <CheckCircle2 size={24} aria-hidden="true" />
            <h3>Queue is clear</h3>
            <p className="muted">
              Keep watching live logs or pipelines. The top-bar pill lights up when any agent asks a
              question.
            </p>
          </div>
        ) : listMode ? (
          <div className="pq-drawer-list">
            {sorted.map((item) => {
              const expiry = formatTimeLeft(item.expiresAt);
              return (
                <button
                  key={item.questionId}
                  type="button"
                  className={`pq-list-row${expiry.urgent ? " urgent" : ""}`}
                  onClick={() => {
                    focusQuestion(item.questionId);
                    setListMode(false);
                  }}
                >
                  <div className="pq-list-row-top">
                    <span className="pq-dep-tag">{item.deploymentName}</span>
                    <span className="mono pq-list-target">
                      {item.tenant.split("/")[1] ?? item.tenant} {targetLabel(item)}
                    </span>
                    <span className={`pq-expiry-mini${expiry.urgent ? " urgent" : ""}`}>
                      {expiry.text}
                    </span>
                  </div>
                  <div className="pq-list-question">{item.question}</div>
                </button>
              );
            })}
          </div>
        ) : current === null ? null : (
          <>
            <div className="pq-stepper">
              <button
                type="button"
                disabled={sorted.length <= 1}
                onClick={() => stepItem(-1)}
                aria-label="Previous question"
              >
                <ChevronLeft size={14} aria-hidden="true" />
              </button>
              <span className="muted">
                <strong>{currentIndex + 1}</strong> of {sorted.length} ·{" "}
                <span className="mono">{current.deploymentName}</span>
              </span>
              <button
                type="button"
                disabled={sorted.length <= 1}
                onClick={() => stepItem(1)}
                aria-label="Next question"
              >
                <ChevronRight size={14} aria-hidden="true" />
              </button>
            </div>

            <div className="pq-drawer-unit">
              <h3 className="pq-drawer-unit-title">{current.targetTitle}</h3>
              <UnitMetaRow item={current} />
              <div className="pq-question-box">{current.question}</div>
              <AnswerControls item={current} scope={store.scope} compact />
            </div>
          </>
        )}

        {store.activity.length > 0 ? (
          <div className="pq-drawer-activity">
            <div className="muted">Last wake event</div>
            <div className="mono">{store.activity[0]?.summary}</div>
          </div>
        ) : null}
      </div>
    </aside>
  );
}

/** Simulated desktop "needs-input" notification toast that deep-links to the waiting unit. */
export function SimulatedNeedsInputToast({
  onOpenInstall,
}: {
  onOpenInstall: (installDir: string) => void;
}) {
  const variant = usePausedVariant();
  const store = usePausedStore();
  if (variant === null || store.toast === null) return null;
  const toast = store.toast;

  const handleOpen = (): void => {
    focusQuestion(toast.questionId);
    dismissToast();
    if (variant === "A") {
      setInboxOpen(true);
    } else if (variant === "B") {
      requestPausedTab(toast.installDir, toast.questionId);
      onOpenInstall(toast.installDir);
    } else {
      setDrawerOpen(true);
    }
  };

  return (
    <div className="pq-toast" role="alert">
      <div className="pq-toast-head">
        <Bell size={14} aria-hidden="true" />
        <strong>
          Needs input · {toast.tenant} {toast.targetLabel}
        </strong>
        <button type="button" className="pq-icon-btn" onClick={dismissToast} aria-label="Dismiss">
          <X size={13} aria-hidden="true" />
        </button>
      </div>
      <p className="pq-toast-body">{toast.question}</p>
      <div className="pq-toast-foot">
        <span className="muted">{toast.deploymentName}</span>
        <button type="button" className="pq-submit mini" onClick={handleOpen}>
          Open question
        </button>
      </div>
    </div>
  );
}

/** Scoped prototype stylesheet using apps/console's CSS custom properties. */
export function PausedPrototypeStyle() {
  return (
    <style>{`
      .proto-switcher {
        position: fixed;
        bottom: 14px;
        left: 50%;
        transform: translateX(-50%);
        z-index: 1200;
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 6px 12px;
        border-radius: 999px;
        background: #14171c;
        color: #f4f6f8;
        border: 1px solid #343b46;
        font: 12.5px var(--font-sans, system-ui, sans-serif);
        box-shadow: 0 8px 28px rgba(0, 0, 0, 0.35);
        max-width: calc(100vw - 24px);
      }
      .proto-switcher-nav,
      .proto-switcher-sim {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .proto-switcher-sep {
        width: 1px;
        height: 16px;
        background: #343b46;
      }
      .proto-switcher button {
        background: transparent;
        color: #e7eaee;
        border: 1px solid #454d59;
        border-radius: 999px;
        padding: 2px 9px;
        font-size: 12px;
        cursor: pointer;
        white-space: nowrap;
      }
      .proto-switcher button:hover {
        background: #252b34;
      }
      .proto-switcher button.active {
        background: #9a6700;
        border-color: #e3b341;
        color: #fff;
      }
      .proto-switcher-label {
        white-space: nowrap;
      }

      .pq-badge {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 19px;
        height: 19px;
        padding: 0 6px;
        border-radius: 999px;
        font-size: 11px;
        font-weight: 600;
        line-height: 1;
      }
      .pq-badge.amber {
        background: color-mix(in srgb, var(--warn) 18%, transparent);
        color: var(--warn);
        border: 1px solid color-mix(in srgb, var(--warn) 42%, transparent);
      }
      .pq-badge.mini {
        min-width: 16px;
        height: 16px;
        padding: 0 4px;
        font-size: 10.5px;
        margin-left: auto;
      }

      .pq-rail-top {
        padding: 8px 10px 0;
      }
      .pq-rail-inbox {
        width: 100%;
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 7px 10px;
        border-radius: 7px;
        border: 1px solid transparent;
        background: transparent;
        color: var(--fg);
        text-align: left;
        font-weight: 500;
      }
      .pq-rail-inbox:hover {
        background: var(--chip);
      }
      .pq-rail-inbox.has-items {
        background: var(--attention-bg);
        border-color: color-mix(in srgb, var(--warn) 32%, transparent);
      }
      .pq-rail-inbox.current {
        background: var(--chip-set);
        border-color: color-mix(in srgb, var(--accent) 45%, transparent);
      }
      .pq-rail-inbox-label {
        flex: 1;
      }

      .pq-rail-inline-badge {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        margin-left: 6px;
        padding: 1px 6px;
        border-radius: 999px;
        font-size: 11px;
        font-weight: 600;
        background: color-mix(in srgb, var(--warn) 16%, transparent);
        color: var(--warn);
        border: 1px solid color-mix(in srgb, var(--warn) 35%, transparent);
        cursor: pointer;
      }
      .pq-rail-inline-badge:hover {
        background: color-mix(in srgb, var(--warn) 26%, transparent);
      }
      .pq-foot-pill {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        height: 28px;
        padding: 0 8px;
        border-radius: 6px;
        border: 1px solid color-mix(in srgb, var(--warn) 40%, transparent);
        background: var(--attention-bg);
        color: var(--warn);
        font-size: 12px;
        font-weight: 600;
      }

      .pq-inbox-shell {
        max-width: none;
        display: flex;
        flex-direction: column;
        gap: 12px;
        padding-bottom: 72px;
      }
      .pq-inbox-header {
        display: flex;
        flex-wrap: wrap;
        align-items: flex-end;
        justify-content: space-between;
        gap: 12px;
      }
      .pq-inbox-header p {
        margin: 2px 0 0;
        font-size: 13px;
      }
      .pq-filter-bar {
        display: flex;
        gap: 6px;
        flex-wrap: wrap;
      }
      .pq-filter-chip {
        border-radius: 999px;
        padding: 4px 11px;
        font-size: 12.5px;
        background: var(--panel);
        border: 1px solid var(--line);
      }
      .pq-filter-chip.active {
        background: var(--chip-set);
        border-color: var(--accent);
        color: var(--accent);
        font-weight: 600;
      }

      .pq-split {
        display: grid;
        grid-template-columns: 330px minmax(0, 1fr);
        gap: 16px;
        align-items: start;
      }
      @media (max-width: 900px) {
        .pq-split {
          grid-template-columns: 1fr;
        }
      }
      .pq-list {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .pq-list-row {
        display: flex;
        flex-direction: column;
        gap: 6px;
        text-align: left;
        padding: 10px 12px;
        border-radius: 8px;
        border: 1px solid var(--line);
        background: var(--panel);
        border-left: 3px solid transparent;
      }
      .pq-list-row:hover {
        border-color: var(--muted);
      }
      .pq-list-row.urgent {
        border-left-color: var(--fail);
      }
      .pq-list-row.selected {
        background: var(--chip-set);
        border-color: var(--accent);
        border-left-color: var(--accent);
      }
      .pq-list-row-top {
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 12px;
      }
      .pq-list-target {
        font-weight: 600;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .pq-expiry-mini {
        margin-left: auto;
        font-size: 11px;
        color: var(--muted);
        white-space: nowrap;
      }
      .pq-expiry-mini.urgent {
        color: var(--fail);
        font-weight: 600;
      }
      .pq-list-question {
        font-size: 13px;
        line-height: 1.4;
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
      }
      .pq-list-row-foot {
        display: flex;
        justify-content: space-between;
        font-size: 11.5px;
      }

      .pq-detail {
        background: var(--panel);
        border: 1px solid var(--line);
        border-radius: 10px;
        padding: 18px 20px;
        display: flex;
        flex-direction: column;
        gap: 14px;
      }
      .pq-detail-head h2 {
        margin: 6px 0 8px;
        font-size: 16px;
      }
      .pq-detail-eyebrow {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 12px;
      }
      .pq-dep-tag {
        padding: 1px 7px;
        border-radius: 4px;
        background: var(--chip);
        font-size: 11.5px;
        font-weight: 600;
      }
      .pq-meta {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
        font-size: 12px;
      }
      .pq-chip {
        padding: 2px 7px;
        border-radius: 5px;
        background: var(--chip);
        color: var(--fg);
      }
      .pq-link {
        display: inline-flex;
        align-items: center;
        gap: 3px;
        text-decoration: none;
      }
      .pq-link:hover {
        text-decoration: underline;
      }
      .pq-qcount {
        padding: 2px 7px;
        border-radius: 5px;
        background: var(--attention-bg);
        color: var(--warn);
        font-weight: 600;
      }
      .pq-expiry {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        color: var(--muted);
      }
      .pq-expiry.urgent {
        color: var(--fail);
        font-weight: 600;
      }

      .pq-question-box {
        padding: 12px 14px;
        border-radius: 8px;
        background: var(--attention-bg);
        border: 1px solid color-mix(in srgb, var(--warn) 32%, transparent);
        font-size: 14px;
        line-height: 1.5;
        font-weight: 500;
      }

      .pq-controls {
        display: flex;
        flex-direction: column;
        gap: 12px;
      }
      .pq-context-toggle {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        border: none;
        padding: 2px 0;
        background: transparent;
        color: var(--muted);
        font-size: 12.5px;
      }
      .pq-context-toggle:hover {
        color: var(--fg);
      }
      .pq-context-body {
        margin: 6px 0 0;
        padding: 10px 12px;
        border-radius: 7px;
        background: var(--dark-bg);
        border: 1px solid var(--line);
        white-space: pre-wrap;
        font-size: 12px;
        line-height: 1.45;
      }

      .pq-choices {
        display: flex;
        flex-direction: column;
        gap: 7px;
      }
      .pq-choice {
        display: flex;
        align-items: center;
        gap: 9px;
        text-align: left;
        padding: 9px 12px;
        border-radius: 7px;
        border: 1px solid var(--line);
        background: var(--bg);
        transition: border-color 120ms ease, background 120ms ease;
      }
      .pq-choice:hover:not(:disabled) {
        border-color: var(--accent);
      }
      .pq-choice.selected {
        background: var(--chip-set);
        border-color: var(--accent);
        font-weight: 600;
      }
      .pq-choice:disabled {
        opacity: 0.55;
        cursor: not-allowed;
      }
      .pq-kbd {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 20px;
        height: 20px;
        padding: 0 5px;
        border-radius: 4px;
        border: 1px solid var(--line);
        background: var(--panel);
        font-family: var(--font-mono, monospace);
        font-size: 11px;
        color: var(--muted);
      }

      .pq-freeform textarea {
        width: 100%;
        padding: 9px 11px;
        border-radius: 7px;
        border: 1px solid var(--line);
        background: var(--bg);
        color: var(--fg);
        font: inherit;
        resize: vertical;
      }
      .pq-freeform textarea:focus {
        outline: 2px solid color-mix(in srgb, var(--accent) 45%, transparent);
        border-color: var(--accent);
      }
      .pq-choice-only {
        margin: 0;
        font-size: 12.5px;
      }

      .pq-actions {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
      }
      .pq-submit {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 6px 14px;
        border-radius: 7px;
        border: 1px solid var(--accent);
        background: var(--accent);
        color: #fff;
        font-weight: 600;
      }
      .pq-submit.mini {
        padding: 4px 10px;
        font-size: 12px;
      }
      .pq-submit:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
      .pq-cancel-btn {
        color: var(--muted);
        border-color: transparent;
        background: transparent;
      }
      .pq-cancel-btn:hover:not(:disabled) {
        color: var(--fail);
        border-color: color-mix(in srgb, var(--fail) 35%, transparent);
      }
      .pq-cancel-confirm {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 12.5px;
      }
      .pq-danger {
        border-color: var(--fail);
        color: var(--fail);
        font-weight: 600;
      }
      .pq-icon-btn {
        border: none;
        background: transparent;
        padding: 3px;
        color: var(--muted);
        display: inline-flex;
        align-items: center;
      }
      .pq-icon-btn:hover {
        color: var(--fg);
      }

      .pq-readonly,
      .pq-conflict {
        padding: 10px 12px;
        border-radius: 8px;
        font-size: 13px;
      }
      .pq-readonly {
        display: flex;
        align-items: center;
        gap: 8px;
        background: var(--dark-bg);
        border: 1px solid var(--line);
        color: var(--muted);
      }
      .pq-conflict {
        background: color-mix(in srgb, var(--fail) 10%, var(--panel));
        border: 1px solid color-mix(in srgb, var(--fail) 42%, transparent);
        display: flex;
        flex-direction: column;
        gap: 5px;
      }
      .pq-conflict p {
        margin: 0;
      }
      .pq-conflict-head {
        display: flex;
        align-items: center;
        gap: 6px;
        color: var(--fail);
      }
      .pq-conflict-head button {
        margin-left: auto;
      }
      .pq-quote {
        font-style: italic;
      }
      .pq-conflict-foot {
        font-size: 12.5px;
        color: var(--muted);
      }

      .pq-empty {
        padding: 40px 24px;
        text-align: center;
        border: 1px dashed var(--line);
        border-radius: 10px;
        background: var(--panel);
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 6px;
      }
      .pq-empty svg {
        color: var(--ok);
      }
      .pq-empty h2,
      .pq-empty h3,
      .pq-empty p {
        margin: 0;
      }
      .pq-activity-list {
        margin: 12px 0 0;
        padding: 0;
        list-style: none;
        font-size: 12px;
        color: var(--muted);
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .pq-recent-strip {
        padding-top: 10px;
        border-top: 1px solid var(--line);
        display: flex;
        gap: 10px;
        font-size: 12px;
      }

      .pq-overview-banner {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        padding: 12px 14px;
        margin-bottom: 14px;
        border-radius: 9px;
        background: var(--attention-bg);
        border: 1px solid color-mix(in srgb, var(--warn) 38%, transparent);
      }
      .pq-overview-banner-title {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 7px;
        font-size: 13.5px;
      }
      .pq-overview-banner-title svg {
        color: var(--warn);
      }
      .pq-overview-banner-preview {
        margin: 4px 0 0;
        font-size: 13px;
        color: var(--fg);
      }

      .pq-tab-body {
        display: flex;
        flex-direction: column;
        gap: 14px;
        padding-bottom: 72px;
      }
      .pq-tab-head {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
      }
      .pq-group {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .pq-group-heading {
        margin: 4px 0 0;
        font-size: 12.5px;
        color: var(--muted);
        font-weight: 600;
      }
      .pq-card-stack {
        display: flex;
        flex-direction: column;
        gap: 12px;
      }
      .pq-card {
        background: var(--panel);
        border: 1px solid var(--line);
        border-radius: 9px;
        padding: 14px 16px;
        display: flex;
        flex-direction: column;
        gap: 12px;
      }
      .pq-card.focused {
        border-color: var(--accent);
        box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 18%, transparent);
      }
      .pq-card-head {
        display: flex;
        justify-content: space-between;
        gap: 12px;
      }
      .pq-card-title {
        font-weight: 600;
        margin-bottom: 5px;
      }
      .pq-card-age {
        font-size: 12px;
        white-space: nowrap;
      }

      .pq-route-pill {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 3px 10px;
        border-radius: 999px;
        font-size: 12px;
        font-weight: 600;
        border: 1px solid var(--line);
        background: var(--bg);
        color: var(--muted);
        white-space: nowrap;
      }
      .pq-route-pill.has-items {
        background: var(--attention-bg);
        border-color: color-mix(in srgb, var(--warn) 45%, transparent);
        color: var(--warn);
      }
      .pq-route-pill.urgent {
        border-color: color-mix(in srgb, var(--fail) 55%, transparent);
        color: var(--fail);
      }
      .pq-route-pill.open {
        box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 30%, transparent);
      }
      .pq-route-dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: currentColor;
      }

      .pq-drawer {
        position: absolute;
        top: 40px;
        right: 0;
        bottom: 0;
        width: min(460px, 100%);
        z-index: 40;
        background: var(--panel);
        border-left: 1px solid var(--line);
        box-shadow: -10px 0 32px rgba(0, 0, 0, 0.16);
        display: flex;
        flex-direction: column;
      }
      .pq-drawer-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 10px 14px;
        border-bottom: 1px solid var(--line);
      }
      .pq-drawer-title {
        display: flex;
        align-items: center;
        gap: 7px;
      }
      .pq-drawer-head-actions {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .pq-drawer-mode {
        font-size: 12px;
        padding: 2px 8px;
      }
      .pq-drawer-body {
        flex: 1;
        overflow-y: auto;
        padding: 14px 16px 76px;
        display: flex;
        flex-direction: column;
        gap: 12px;
      }
      .pq-stepper {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 6px 8px;
        border-radius: 7px;
        background: var(--bg);
        border: 1px solid var(--line);
        font-size: 12.5px;
      }
      .pq-stepper button {
        padding: 2px 6px;
        display: inline-flex;
        align-items: center;
      }
      .pq-drawer-unit {
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .pq-drawer-unit-title {
        margin: 0;
        font-size: 14.5px;
      }
      .pq-drawer-list {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .pq-drawer-activity {
        margin-top: auto;
        padding-top: 10px;
        border-top: 1px solid var(--line);
        font-size: 12px;
        display: flex;
        flex-direction: column;
        gap: 3px;
      }

      .pq-toast {
        position: fixed;
        top: 52px;
        right: 16px;
        width: 340px;
        z-index: 1100;
        background: var(--panel);
        border: 1px solid color-mix(in srgb, var(--warn) 50%, transparent);
        border-radius: 10px;
        padding: 12px 14px;
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.24);
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .pq-toast-head {
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 12.5px;
      }
      .pq-toast-head svg {
        color: var(--warn);
      }
      .pq-toast-head button {
        margin-left: auto;
      }
      .pq-toast-body {
        margin: 0;
        font-size: 13px;
        line-height: 1.4;
      }
      .pq-toast-foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        font-size: 12px;
      }
    `}</style>
  );
}
