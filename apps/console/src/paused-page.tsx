import { useEffect, useMemo, useRef, useState } from "react";
import type { PausedUnitRow, PausedVerbResponse, PausedWinner } from "phoebe-agent/contracts";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  Inbox,
  Lock,
  Send,
  X,
} from "lucide-react";
import { age } from "./facts.ts";
import { useLatest } from "./hooks.ts";
import {
  answerText,
  byUrgency,
  CHOICE_KEYS,
  focusOf,
  itemKey,
  repoOf,
  targetLabel,
  timeLeft,
  type PausedDeployment,
  type PausedHint,
  type PausedItem,
  type PausedSource,
} from "./paused.ts";
import { requestTrouble } from "./remote-client.ts";

type Listing =
  | { kind: "loading" }
  | { kind: "rows"; rows: PausedUnitRow[] }
  | { kind: "too-old" }
  | { kind: "trouble"; why: string };

type Banner =
  | { kind: "conflict"; label: string; detail: string; winner: PausedWinner | null }
  | { kind: "gone"; label: string; detail: string };

/** A notification's ask to show one card, numbered so the same ask twice still lands. */
export type PausedFocus = { hint: PausedHint; seq: number };

/**
 * The Needs input inbox (#1143): every unit waiting for an answer across every
 * deployment, the one that lapses first at the top, and the selected one's
 * question beside the queue with the controls that answer or cancel it.
 */
export function PausedInbox({
  deployments,
  sourceOf,
  now,
  focus = null,
  onFocused,
}: {
  deployments: readonly PausedDeployment[];
  sourceOf: (deployment: PausedDeployment) => PausedSource | null;
  now: Date;
  focus?: PausedFocus | null;
  onFocused?: () => void;
}) {
  const [listings, setListings] = useState<Record<string, Listing>>({});
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set());
  const [filter, setFilter] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [sending, setSending] = useState<ReadonlySet<string>>(() => new Set());
  const [refusals, setRefusals] = useState<Readonly<Record<string, string>>>({});
  const sourceOfNow = useLatest(sourceOf);
  const byKey = useMemo(
    () => new Map(deployments.map((deployment) => [deployment.key, deployment])),
    [deployments],
  );
  const deploymentsNow = useLatest(byKey);

  const wanted = deployments.filter((deployment) => deployment.waiting > 0);
  const waitingSignature = JSON.stringify(
    wanted.map((deployment) => [deployment.key, deployment.waiting, deployment.askedStamp]),
  );

  useEffect(() => {
    let live = true;
    const keys = (JSON.parse(waitingSignature) as [string][]).map(([key]) => key);
    setListings((before) => {
      const next: Record<string, Listing> = {};
      for (const key of keys) next[key] = before[key] ?? { kind: "loading" };
      return next;
    });
    for (const key of keys) {
      const deployment = deploymentsNow().get(key);
      const source = deployment === undefined ? null : sourceOfNow()(deployment);
      if (source === null) {
        setListings((before) => ({
          ...before,
          [key]: { kind: "trouble", why: "this console cannot reach it" },
        }));
        continue;
      }
      source.list().then(
        (list) => {
          if (!live) return;
          setListings((before) =>
            key in before
              ? {
                  ...before,
                  [key]: list.kind === "list" ? { kind: "rows", rows: list.rows } : list,
                }
              : before,
          );
        },
        (error: unknown) => {
          if (!live) return;
          setListings((before) =>
            key in before
              ? { ...before, [key]: { kind: "trouble", why: requestTrouble(error) } }
              : before,
          );
        },
      );
    }
    return () => {
      live = false;
    };
  }, [waitingSignature, deploymentsNow, sourceOfNow]);

  const items = useMemo(() => {
    const found: PausedItem[] = [];
    for (const [key, listing] of Object.entries(listings)) {
      const deployment = byKey.get(key);
      if (deployment === undefined || listing.kind !== "rows") continue;
      for (const row of listing.rows) {
        const item = { deployment, row };
        if (!gone.has(itemKey(item))) found.push(item);
      }
    }
    return byUrgency(found);
  }, [listings, byKey, gone]);

  const loading = wanted.some((deployment) => {
    const listing = listings[deployment.key];
    return listing === undefined || listing.kind === "loading";
  });

  const pending = useRef<PausedHint | null>(null);
  const focusSeq = focus?.seq ?? null;
  const focusHint = useLatest(focus?.hint ?? null);
  const focusedNow = useLatest(onFocused);
  const listingsNow = useLatest(listings);
  useEffect(() => {
    const hint = focusHint();
    if (hint === null) return;
    pending.current = hint;
    setFilter(null);
  }, [focusSeq, focusHint]);
  useEffect(() => {
    const hint = pending.current;
    if (hint === null) return;
    const target = hint.deployment === null ? undefined : listingsNow()[hint.deployment];
    if (target?.kind === "loading") return;
    const found = focusOf(items, hint);
    if (found === null && loading) return;
    if (found !== null) setSelected(itemKey(found));
    pending.current = null;
    focusedNow()?.();
  }, [items, loading, focusSeq, listingsNow, focusedNow]);

  const chips = useMemo(
    () =>
      deployments
        .map((deployment) => ({
          deployment,
          count: items.filter((item) => item.deployment.key === deployment.key).length,
        }))
        .filter((chip) => chip.count > 0),
    [deployments, items],
  );

  const filterOn = filter !== null && chips.some((chip) => chip.deployment.key === filter);
  const visible = filterOn ? items.filter((item) => item.deployment.key === filter) : items;
  const current = visible.find((item) => itemKey(item) === selected) ?? visible[0] ?? null;

  const visibleNow = useLatest(visible);
  const currentKeyNow = useLatest(current === null ? null : itemKey(current));

  const leave = (item: PausedItem, why: Banner | null): void => {
    const key = itemKey(item);
    setGone((before) => new Set(before).add(key));
    setBanner(why);
    if (currentKeyNow() !== key) return;
    const shown = visibleNow();
    const at = shown.findIndex((candidate) => itemKey(candidate) === key);
    const rest = shown.filter((candidate) => itemKey(candidate) !== key);
    const next = rest[Math.min(Math.max(at, 0), rest.length - 1)] ?? null;
    setSelected(next === null ? null : itemKey(next));
  };

  const send = (
    item: PausedItem,
    ask: (source: PausedSource) => Promise<PausedVerbResponse>,
  ): void => {
    const key = itemKey(item);
    const source = sourceOf(item.deployment);
    if (source === null || !item.deployment.operate || sending.has(key)) return;
    const refuse = (refusal: string | null): void =>
      setRefusals((before) => {
        const rest = Object.fromEntries(Object.entries(before).filter(([held]) => held !== key));
        return refusal === null ? rest : { ...rest, [key]: refusal };
      });
    const done = (refusal: string | null): void => {
      setSending((before) => new Set([...before].filter((held) => held !== key)));
      refuse(refusal);
    };
    setSending((before) => new Set(before).add(key));
    refuse(null);
    ask(source).then(
      (response) => done(settled(item, response) ? null : response.detail),
      (error: unknown) => done(requestTrouble(error)),
    );
  };

  const settled = (item: PausedItem, response: PausedVerbResponse): boolean => {
    const label = `${item.row.tenant} ${targetLabel(item.row)}`;
    switch (response.outcome) {
      case "answered":
      case "cancelled":
        leave(item, null);
        return true;
      case "conflict":
        leave(item, {
          kind: "conflict",
          label,
          detail: response.detail,
          winner: response.winner ?? null,
        });
        return true;
      case "not-found":
        leave(item, { kind: "gone", label, detail: response.detail });
        return true;
      default:
        return false;
    }
  };

  const troubles = Object.entries(listings).flatMap(([key, listing]) => {
    const name = byKey.get(key)?.name ?? key;
    if (listing.kind === "trouble")
      return [{ key, text: `${name} could not be asked: ${listing.why}` }];
    if (listing.kind === "too-old") {
      return [{ key, text: `${name} runs a phoebe-agent too old to list its waiting units here` }];
    }
    return [];
  });

  return (
    <main className="main paused-inbox" aria-label="Needs input">
      <header className="paused-head">
        <div>
          <h1>Needs input</h1>
          <p className="muted">
            Units across every deployment that stopped to ask a question. Press{" "}
            <kbd className="paused-kbd">1</kbd> to <kbd className="paused-kbd">5</kbd> to pick a
            choice and <kbd className="paused-kbd">Ctrl+Enter</kbd> to send what you typed.
          </p>
        </div>
        {items.length === 0 ? null : (
          <div className="paused-chips" role="group" aria-label="Filter by deployment">
            <button
              type="button"
              className={`paused-chip${filterOn ? "" : " active"}`}
              aria-pressed={!filterOn}
              onClick={() => setFilter(null)}
            >
              All ({items.length})
            </button>
            {chips.map((chip) => (
              <button
                key={chip.deployment.key}
                type="button"
                className={`paused-chip${filterOn && filter === chip.deployment.key ? " active" : ""}`}
                aria-pressed={filterOn && filter === chip.deployment.key}
                onClick={() => setFilter(chip.deployment.key)}
              >
                {chip.deployment.name} ({chip.count})
              </button>
            ))}
          </div>
        )}
      </header>

      {banner === null ? null : (
        <SettledBanner banner={banner} now={now} onDismiss={() => setBanner(null)} />
      )}

      {troubles.map((trouble) => (
        <p key={trouble.key} className="warning small" role="status">
          {trouble.text}.
        </p>
      ))}

      {visible.length === 0 ? (
        loading ? (
          <p className="muted" role="status">
            Asking each deployment for its waiting units…
          </p>
        ) : (
          <div className="paused-empty" role="status">
            <CheckCircle2 size={28} aria-hidden="true" />
            <h2>All caught up</h2>
            <p className="muted">No unit is waiting for an answer on any deployment.</p>
          </div>
        )
      ) : (
        <div className="paused-split">
          <ul className="paused-queue" aria-label="Waiting units">
            {visible.map((item) => {
              const key = itemKey(item);
              const left = timeLeft(item.row.expiresAt, now);
              const chosen = current !== null && itemKey(current) === key;
              return (
                <li key={key}>
                  <button
                    type="button"
                    className={`paused-card${chosen ? " selected" : ""}${left.urgent ? " urgent" : ""}`}
                    aria-current={chosen ? "true" : undefined}
                    onClick={() => setSelected(key)}
                  >
                    <span className="paused-card-top">
                      <span className="paused-tag">{item.deployment.name}</span>
                      <span className="mono paused-card-target">
                        {repoOf(item.row.tenant)} {targetLabel(item.row)}
                      </span>
                      <span className={`paused-left${left.urgent ? " urgent" : ""}`}>
                        {left.text}
                      </span>
                    </span>
                    <span className="paused-card-question">{item.row.question}</span>
                    <span className="paused-card-foot muted">
                      <span>
                        {item.row.kind} · Q {item.row.questionIndex}/{item.row.maxQuestionsPerUnit}
                      </span>
                      <span>{age(item.row.askedAt, now)} ago</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          {current === null ? null : (
            <DecisionPane
              key={itemKey(current)}
              item={current}
              reachable={sourceOf(current.deployment) !== null}
              busy={sending.has(itemKey(current))}
              refusal={refusals[itemKey(current)] ?? null}
              now={now}
              onAnswer={(text) =>
                send(current, (source) => source.answer(current.row.questionId, text))
              }
              onCancel={() => send(current, (source) => source.cancel(current.row.questionId))}
            />
          )}
        </div>
      )}
    </main>
  );
}

function SettledBanner({
  banner,
  now,
  onDismiss,
}: {
  banner: Banner;
  now: Date;
  onDismiss: () => void;
}) {
  const winner = banner.kind === "conflict" ? banner.winner : null;
  return (
    <div className="paused-conflict" role="alert">
      <div className="paused-conflict-head">
        <AlertTriangle size={15} aria-hidden="true" />
        <strong>
          {banner.kind === "conflict"
            ? `${banner.label} was already answered`
            : `${banner.label} is no longer waiting`}
        </strong>
        <button type="button" className="paused-icon" aria-label="Dismiss" onClick={onDismiss}>
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      {winner === null ? (
        <p>{banner.detail}.</p>
      ) : (
        <>
          <p>
            <strong>{winner.author === null ? "Someone" : `@${winner.author}`}</strong> replied on
            GitHub {age(winner.createdAt, now)} ago, and that reply is the answer:{" "}
            <q className="paused-quote">{excerpt(winner.body)}</q>
          </p>
          {winner.url === null ? null : (
            <p className="paused-conflict-foot">
              <a href={winner.url} target="_blank" rel="noreferrer">
                Open the reply on GitHub <ExternalLink size={11} aria-hidden="true" />
              </a>
            </p>
          )}
        </>
      )}
    </div>
  );
}

function DecisionPane({
  item,
  reachable,
  busy,
  refusal,
  now,
  onAnswer,
  onCancel,
}: {
  item: PausedItem;
  reachable: boolean;
  busy: boolean;
  refusal: string | null;
  now: Date;
  onAnswer: (text: string) => void;
  onCancel: () => void;
}) {
  const { row, deployment } = item;
  const [choice, setChoice] = useState<number | null>(null);
  const [freeform, setFreeform] = useState("");
  const [contextOpen, setContextOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const locked = !deployment.operate || !reachable;
  const text = answerText({ choice, freeform: row.allowFreeform ? freeform : "" });
  const left = timeLeft(row.expiresAt, now);

  const pick = (index: number): void => {
    setChoice(index);
    setFreeform("");
  };

  const keysNow = useLatest({ locked, busy, count: row.choices.length, pick });
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const { locked: off, busy: sending, count, pick: choose } = keysNow();
      if (off || sending || event.ctrlKey || event.metaKey || event.altKey) return;
      if (typing(event.target)) return;
      const digit = Number(event.key);
      if (!Number.isInteger(digit) || digit < 1 || digit > Math.min(count, CHOICE_KEYS)) return;
      event.preventDefault();
      choose(digit - 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [keysNow]);

  const submit = (): void => {
    if (locked || busy || text === null) return;
    onAnswer(text);
  };

  return (
    <section className="paused-detail" aria-label="Selected question">
      <div>
        <div className="paused-eyebrow">
          <span className="paused-tag">{deployment.name}</span>
          <span className="muted">Asked {age(row.askedAt, now)} ago</span>
        </div>
        <h2>{row.target?.title ?? `${row.tenant} ${targetLabel(row)}`}</h2>
        <div className="paused-meta">
          <span className="paused-meta-chip mono">{row.tenant}</span>
          <span className="paused-meta-chip">{row.pipeline}</span>
          <span className="paused-meta-chip">{row.kind}</span>
          {row.target === null ? (
            <span className="mono">{targetLabel(row)}</span>
          ) : (
            <a className="paused-link mono" href={row.target.url} target="_blank" rel="noreferrer">
              {targetLabel(row)} on GitHub <ExternalLink size={11} aria-hidden="true" />
            </a>
          )}
          <span className="paused-qcount">
            Q {row.questionIndex}/{row.maxQuestionsPerUnit}
          </span>
          <span className={`paused-expiry${left.urgent ? " urgent" : ""}`}>
            <Clock size={11} aria-hidden="true" />
            {left.text}
          </span>
        </div>
      </div>

      {locked ? (
        <p className="paused-readonly" role="note">
          <Lock size={14} aria-hidden="true" />
          <span>
            {!reachable
              ? "This console cannot reach this deployment to answer. Reply on GitHub instead."
              : "This device is paired with read scope, so it can look but not answer or cancel. Pair again with operate, or reply on GitHub."}
          </span>
        </p>
      ) : null}

      <div className="paused-question">{row.question}</div>

      {row.context === undefined ? null : (
        <div>
          <button
            type="button"
            className="paused-context-toggle"
            aria-expanded={contextOpen}
            onClick={() => setContextOpen((open) => !open)}
          >
            {contextOpen ? (
              <ChevronDown size={14} aria-hidden="true" />
            ) : (
              <ChevronRight size={14} aria-hidden="true" />
            )}
            Agent context
          </button>
          {contextOpen ? <pre className="paused-context mono">{row.context}</pre> : null}
        </div>
      )}

      {row.choices.length === 0 ? null : (
        <div className="paused-choices" role="radiogroup" aria-label="Choices">
          {row.choices.map((offered, index) => {
            const on = choice === index && freeform.trim() === "";
            return (
              <button
                key={index}
                type="button"
                role="radio"
                aria-checked={on}
                disabled={locked || busy}
                className={`paused-choice${on ? " selected" : ""}`}
                onClick={() => pick(index)}
              >
                {index < CHOICE_KEYS ? <kbd className="paused-kbd">{index + 1}</kbd> : null}
                <span>{offered}</span>
              </button>
            );
          })}
        </div>
      )}

      {row.allowFreeform ? (
        <textarea
          className="paused-freeform"
          aria-label="Your answer"
          rows={3}
          disabled={locked || busy}
          value={freeform}
          placeholder={
            row.choices.length > 0
              ? "Or write an answer of your own (Ctrl+Enter sends it)"
              : "Write your answer (Ctrl+Enter sends it)"
          }
          onChange={(event) => setFreeform(event.target.value)}
          onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
              event.preventDefault();
              submit();
            }
          }}
        />
      ) : (
        <p className="paused-choice-only muted small">
          This question takes one of its choices and no answer of your own.
        </p>
      )}

      {refusal === null ? null : (
        <p className="refusal" role="alert">
          {refusal}
        </p>
      )}

      <div className="paused-actions">
        <button
          type="button"
          className="paused-submit"
          disabled={locked || busy || text === null}
          onClick={submit}
        >
          <Send size={13} aria-hidden="true" />
          {busy ? "Sending…" : "Answer and resume"}
        </button>
        {confirming ? (
          <span className="paused-cancel-confirm">
            <span className="muted">Drop the paused work and take phoebe:paused off?</span>
            <button
              type="button"
              className="paused-danger"
              disabled={locked || busy}
              onClick={() => {
                setConfirming(false);
                onCancel();
              }}
            >
              Confirm cancel
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirming(false)}>
              Keep waiting
            </button>
          </span>
        ) : (
          <button
            type="button"
            className="paused-cancel"
            disabled={locked || busy}
            onClick={() => setConfirming(true)}
          >
            Cancel pause
          </button>
        )}
      </div>
    </section>
  );
}

/** The rail-footer button: the inbox, with the count of units waiting across every deployment. */
export function PausedButton({
  waiting,
  current,
  onOpen,
}: {
  waiting: number;
  current: boolean;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      className={`rail-settings rail-paused${waiting > 0 ? " waiting" : ""}`}
      aria-label={waiting > 0 ? `Needs input: ${waiting} waiting` : "Needs input"}
      aria-current={current ? "page" : undefined}
      title={
        waiting === 0
          ? "No unit is waiting for an answer"
          : waiting === 1
            ? "1 unit is waiting for an answer"
            : `${waiting} units are waiting for an answer`
      }
      onClick={onOpen}
    >
      <Inbox size={16} aria-hidden="true" />
      {waiting > 0 ? (
        <span className="paused-badge" aria-hidden="true">
          {waiting}
        </span>
      ) : null}
    </button>
  );
}

function typing(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  );
}

function excerpt(body: string): string {
  const flat = body.replace(/\s+/g, " ").trim();
  return flat.length > 160 ? `${flat.slice(0, 157)}…` : flat;
}
