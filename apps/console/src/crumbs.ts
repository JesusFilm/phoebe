import type { LocalInstall, RemoteRecord } from "phoebe-agent/contracts";
import type { Surface } from "./companion.ts";
import { hostnameOf } from "./reachability.ts";
import type { Route } from "./route.ts";

export type Crumbs = readonly string[];

export function routeCrumbs(input: {
  surface: Surface;
  route: Route;
  open: LocalInstall | null;
  view: "console" | "settings" | "tenant";
  tenant: string | null;
  child?: string | null;
  remote?: RemoteRecord | null;
}): Crumbs {
  const { route, open, view, tenant, child } = input;
  if (route.page === "remote") {
    const remote = input.remote ?? null;
    const host = remote === null ? route.deploymentId : hostnameOf(remote.url);
    const name = remote === null ? "not paired" : remote.name;
    if (route.console === true) return [host, name, "Console"];
    return route.tab === null ? [host, name] : [host, name, route.tab];
  }
  if (open !== null) {
    if (view === "tenant") return ["This machine", open.name, child ?? "tenant", "Config"];
    if (view === "settings") return ["This machine", open.name, "Settings"];
    return ["This machine", open.name, tenant === null ? "Console" : tenant.split("/").pop()!];
  }
  if (route.page === "settings") return ["Settings"];
  if (route.page === "stats") return ["Every deployment"];
  if (route.page === "paused") return ["Needs input"];
  if (route.page === "setup") return ["Set up this machine"];
  return ["Home"];
}
