import { describe, expect, test } from "vite-plus/test";
import {
  ADD_HREF,
  HOME_HREF,
  parseRoute,
  PAUSED_HREF,
  SETTINGS_HREF,
  SETUP_HREF,
  STATS_HREF,
} from "./route.ts";

describe("parseRoute", () => {
  test("an empty hash, a bare hash and home's own hash are all home", () => {
    for (const hash of ["", "#", "#/", HOME_HREF]) {
      expect(parseRoute(hash), hash).toEqual({ page: "home" });
    }
  });

  test("the add page has an address of its own, so the rail's + add can go there", () => {
    expect(parseRoute(ADD_HREF)).toEqual({ page: "add" });
    expect(parseRoute("#/add/folder")).toEqual({ page: "home" });
  });

  test("the settings page has an address of its own, behind the gear on the rail", () => {
    expect(parseRoute(SETTINGS_HREF)).toEqual({ page: "settings" });
    expect(parseRoute("#/settings/theme")).toEqual({ page: "home" });
  });

  test("the fleet stats page has an address of its own, behind the chart icon beside the gear", () => {
    expect(parseRoute(STATS_HREF)).toEqual({ page: "stats" });
    expect(parseRoute("#/stats/week")).toEqual({ page: "home" });
  });

  test("the Needs input inbox has an address of its own, behind the button beside the chart", () => {
    expect(parseRoute(PAUSED_HREF)).toEqual({ page: "paused" });
    expect(parseRoute("#/paused/q_1")).toEqual({ page: "home" });
  });

  test("the setup page has an address of its own, where a machine without Docker opens", () => {
    expect(parseRoute(SETUP_HREF)).toEqual({ page: "setup" });
    expect(parseRoute("#/setup/docker")).toEqual({ page: "home" });
  });

  test("a hash that names no route at all is home", () => {
    for (const hash of ["#/nowhere", "#/d/AAAA", "#nonsense"]) {
      expect(parseRoute(hash), hash).toEqual({ page: "home" });
    }
  });
});

describe("a remote route (map #690)", () => {
  test("is the record's deployment id, with an optional tab", async () => {
    const { parseRoute, remoteHref } = await import("./route.ts");
    expect(parseRoute("#/r/dep_YT")).toEqual({ page: "remote", deploymentId: "dep_YT", tab: null });
    expect(parseRoute("#/r/dep_YT/doctor")).toEqual({
      page: "remote",
      deploymentId: "dep_YT",
      tab: "doctor",
    });
    expect(parseRoute("#/r/dep_YT/nope")).toEqual({ page: "home" });
    expect(parseRoute("#/r/dep_YT/doctor/more")).toEqual({ page: "home" });
    expect(parseRoute("#/r")).toEqual({ page: "home" });
    expect(remoteHref("dep_YT")).toBe("#/r/dep_YT");
    expect(remoteHref("dep_YT", "config")).toBe("#/r/dep_YT/config");
    expect(parseRoute(remoteHref("a/b", "secrets"))).toEqual({
      page: "remote",
      deploymentId: "a/b",
      tab: "secrets",
    });
  });

  test("its console has an address of its own, the view the rail opens", async () => {
    const { parseRoute, remoteConsoleHref } = await import("./route.ts");
    expect(remoteConsoleHref("dep_YT")).toBe("#/r/dep_YT/console");
    expect(parseRoute("#/r/dep_YT/console")).toEqual({
      page: "remote",
      deploymentId: "dep_YT",
      tab: null,
      console: true,
    });
    expect(remoteConsoleHref("dep_YT", "JesusFilm/phoebe")).toBe(
      "#/r/dep_YT/console/JesusFilm%2Fphoebe",
    );
    expect(parseRoute("#/r/dep_YT/console/JesusFilm%2Fphoebe")).toEqual({
      page: "remote",
      deploymentId: "dep_YT",
      tab: null,
      console: true,
      tenant: "JesusFilm/phoebe",
    });
    expect(parseRoute("#/r/dep_YT/console/x/y")).toEqual({ page: "home" });
    expect(parseRoute("#/r/dep_YT/doctor/x")).toEqual({ page: "home" });
  });
});
