import type { ConfigFieldFacts } from "phoebe-agent/contracts";

/** In the order the tab strip draws them. */
export const DEPLOYMENT_TABS = [
  "overview",
  "pipelines",
  "history",
  "doctor",
  "secrets",
  "config",
] as const;

export type DeploymentTab = (typeof DEPLOYMENT_TABS)[number];

/**
 * What the overview's connection card says: which arm this deployment is reached
 * over, what names it there, and how the facts on the page got here.
 *
 * Three lines rather than one sentence, because an operator reading this is
 * usually answering one of the three questions and not the other two.
 */
export type ConnectionCard = {
  /** The arm, in the operator's words: a local install, or a remote. */
  arm: string;
  /** What identifies it — a path on this machine, a tailnet address. */
  detail: string;
  /** How these facts arrived. */
  note: string;
  /**
   * The chip to the same deployment's other route (map #690): `↗ <hostname>`
   * on a local install that is also paired, `↗ this machine` on the remote
   * route of a folder here. Absent when the deployment is reached one way.
   */
  link?: { href: string; text: string; title: string };
};

/** The config as the page can show it, from wherever this arm reads one. */
export type ConfigReading =
  | {
      kind: "file";
      path: string;
      text: string;
      fingerprint: string;
      /** The settings a form can offer. Absent when the companion did not read them. */
      fields?: ConfigFieldFacts[];
    }
  | { kind: "absent"; path: string };

/**
 * Can this tab say anything right now?
 *
 * Five of the six need a report, or for history the running deployment the
 * report came from, and are empty without one. Config is not:
 * it is a file, and a stopped install's config is as true as a running one's.
 */
export function tabHasContent(
  tab: DeploymentTab,
  opts: { report: boolean; config: boolean },
): boolean {
  return tab === "config" ? opts.config : opts.report;
}
