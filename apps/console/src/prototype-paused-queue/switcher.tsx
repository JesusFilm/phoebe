import { useEffect, useState } from "react";
import {
  clearAllPaused,
  fireSimulatedAlert,
  resetPausedFixtures,
  setSessionScope,
  setSimulateRace,
  usePausedStore,
} from "./data.ts";

export const PAUSED_VARIANTS = [
  { key: "A", name: "Cross-fleet inbox" },
  { key: "B", name: "In-deployment tab + banner" },
  { key: "C", name: "Top-bar command drawer" },
] as const;

export type PausedVariantKey = (typeof PAUSED_VARIANTS)[number]["key"];

/** Whether the paused-unit UI prototype is active (`?prototype=paused` in dev builds). */
export function pausedPrototypeOn(): boolean {
  if (!import.meta.env.DEV || typeof location === "undefined") return false;
  return new URLSearchParams(location.search).get("prototype") === "paused";
}

function readVariant(): PausedVariantKey {
  const raw = new URLSearchParams(location.search).get("variant");
  return PAUSED_VARIANTS.some((entry) => entry.key === raw) ? (raw as PausedVariantKey) : "A";
}

const listeners = new Set<() => void>();

function setVariant(key: PausedVariantKey): void {
  const params = new URLSearchParams(location.search);
  params.set("prototype", "paused");
  params.set("variant", key);
  history.replaceState(null, "", `${location.pathname}?${params.toString()}${location.hash}`);
  for (const listener of listeners) listener();
}

/** The active paused-queue prototype variant, or null when the prototype is off. */
export function usePausedVariant(): PausedVariantKey | null {
  const [variant, set] = useState<PausedVariantKey | null>(
    pausedPrototypeOn() ? readVariant() : null,
  );
  useEffect(() => {
    if (!pausedPrototypeOn()) return;
    const listener = (): void => set(readVariant());
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
  return variant;
}

function step(by: number): void {
  const index = PAUSED_VARIANTS.findIndex((entry) => entry.key === readVariant());
  const next = PAUSED_VARIANTS[(index + by + PAUSED_VARIANTS.length) % PAUSED_VARIANTS.length];
  if (next !== undefined) setVariant(next.key);
}

/** Floating bottom bar to switch between UI variants and test edge states. */
export function PausedPrototypeSwitcher() {
  const variant = usePausedVariant();
  const store = usePausedStore();

  useEffect(() => {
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
      if (event.key === "ArrowLeft") step(-1);
      if (event.key === "ArrowRight") step(1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (variant === null) return null;
  const name = PAUSED_VARIANTS.find((entry) => entry.key === variant)?.name ?? "";

  return (
    <div className="proto-switcher" role="region" aria-label="Prototype variant switcher">
      <div className="proto-switcher-nav">
        <button type="button" onClick={() => step(-1)} aria-label="Previous variant">
          ←
        </button>
        <span className="proto-switcher-label">
          <strong>{variant}</strong> ({name})
        </span>
        <button type="button" onClick={() => step(1)} aria-label="Next variant">
          →
        </button>
      </div>
      <span className="proto-switcher-sep" aria-hidden="true" />
      <div className="proto-switcher-sim">
        <button
          type="button"
          className={store.scope === "read" ? "active" : undefined}
          onClick={() => setSessionScope(store.scope === "read" ? "operate" : "read")}
          title="Toggle read-only paired session"
        >
          {store.scope === "read" ? "Scope: read-only" : "Scope: operate"}
        </button>
        <button
          type="button"
          className={store.simulateRace ? "active" : undefined}
          onClick={() => setSimulateRace(!store.simulateRace)}
          title="Next answer returns a 409 GitHub race conflict"
        >
          {store.simulateRace ? "409 race: ON" : "409 race"}
        </button>
        <button
          type="button"
          onClick={fireSimulatedAlert}
          title="Trigger a simulated needs-input desktop notification"
        >
          Fire alert
        </button>
        {store.items.length > 0 ? (
          <button type="button" onClick={clearAllPaused} title="Preview empty queue state">
            Empty
          </button>
        ) : null}
        <button type="button" onClick={resetPausedFixtures} title="Reset seeded paused units">
          Reset ({store.items.length})
        </button>
      </div>
    </div>
  );
}
