import { posix } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { redactSecretShapes } from "../../bootstrap/redact-output.ts";
import { isRecord } from "../dependencies/options.ts";

/** A failing test as its job's log prints it. */
export type NamedTest = { test: string; file: string };

/** A failing test with the part of the log that shows it. */
export type LoggedTest = NamedTest & { excerpt: string };

const TIMESTAMP = /^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/gm;
const LINE_AND_COLUMN = /(?::\d+){1,2}$/;

const RUNNER_CHECKOUT = /^(?:.*\/_?work|\/__w|[A-Za-z]:\/a)\/([^/]+)\/\1\//;

const EXCERPT_BEFORE = 10;
const EXCERPT_AFTER = 40;
const EXCERPT_PLACES = 3;
const EXCERPT_MAX = 6_000;

/** A job's log without colours, timestamps or secret-shaped text. */
export function cleanLog(raw: string): string {
  return redactSecretShapes(stripVTControlCharacters(raw).replace(TIMESTAMP, ""));
}

/**
 * The agent's answer: the failing tests per job id. A job it left out, or whose
 * entry does not read, is absent. Null when the file is no answer at all.
 */
export function parseNamedTests(text: string): Map<number, NamedTest[]> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed["jobs"])) return null;
  const byJob = new Map<number, NamedTest[]>();
  for (const entry of parsed["jobs"] as unknown[]) {
    if (!isRecord(entry) || !Array.isArray(entry["tests"])) continue;
    const tests = (entry["tests"] as unknown[]).flatMap((named) => {
      if (!isRecord(named)) return [];
      const { test, file } = named;
      if (typeof test !== "string" || typeof file !== "string") return [];
      return [{ test: test.trim(), file: file.trim() }];
    });
    byJob.set(Number(entry["id"]), tests);
  }
  return byJob;
}

/**
 * The named tests whose name and file are both in the log, each once. The
 * excerpt shows the places that name the test closest after its file, because a
 * log can print one test name for several files, and the last of those, because
 * runners print their failures last.
 */
export function testsInLog(log: string, named: readonly NamedTest[]): LoggedTest[] {
  const lines = log.split(/\r?\n/);
  const kept = new Map<string, LoggedTest>();
  for (const { test, file } of named) {
    if (test === "" || file === "" || /[\r\n]/.test(test + file)) continue;
    if (!log.includes(test) || !log.includes(file)) continue;
    const key = `${file}\n${test}`;
    if (!kept.has(key)) kept.set(key, { test, file, excerpt: excerptOf(lines, { test, file }) });
  }
  return [...kept.values()];
}

function latestPlacesNearestFile(lines: readonly string[], { test, file }: NamedTest): number[] {
  const places: Array<{ line: number; sinceFile: number }> = [];
  let fileAt = Number.NEGATIVE_INFINITY;
  for (const [line, text] of lines.entries()) {
    if (text.includes(file)) fileAt = line;
    if (text.includes(test)) places.push({ line, sinceFile: line - fileAt });
  }
  return places
    .sort((a, b) => (a.sinceFile === b.sinceFile ? b.line - a.line : a.sinceFile - b.sinceFile))
    .slice(0, EXCERPT_PLACES)
    .map((place) => place.line)
    .sort((a, b) => a - b);
}

function excerptOf(lines: readonly string[], named: NamedTest): string {
  const parts: string[] = [];
  let shownTo = 0;
  for (const line of latestPlacesNearestFile(lines, named)) {
    const to = Math.min(lines.length, line + EXCERPT_AFTER);
    if (line >= shownTo) {
      const from = Math.max(shownTo, line - EXCERPT_BEFORE);
      parts.push(lines.slice(from, to).join("\n"));
      shownTo = to;
    }
  }
  const share = Math.floor(EXCERPT_MAX / Math.max(1, parts.length));
  return parts.map((part) => part.slice(0, share)).join("\n[…]\n");
}

/** Finds the one repository file a path printed in a log means, or null. */
export type FileResolver = (printed: string) => string | null;

/**
 * Resolve against the files in the checkout. A relative path may start in a
 * package's directory, so it means the one file it ends, and none when it ends
 * several. An absolute path starts at the root of the job's checkout: the one
 * GitHub's runners use, or else the first directory below which the rest is a
 * file here. It is never matched against a package, because a file that is not
 * in this checkout would then pass for another of the same name.
 */
export function fileResolver(tracked: readonly string[]): FileResolver {
  const files = new Set(tracked);
  const byName = new Map<string, string[]>();
  for (const path of tracked) {
    const name = posix.basename(path);
    byName.set(name, [...(byName.get(name) ?? []), path]);
  }

  const absoluteFile = (path: string): string | null => {
    const inCheckout = path.replace(RUNNER_CHECKOUT, "");
    if (inCheckout !== path) return files.has(inCheckout) ? inCheckout : null;
    const segments = path.split("/").slice(1);
    for (let from = 0; from < segments.length - 1; from += 1) {
      const rest = segments.slice(from).join("/");
      if (files.has(rest)) return rest;
    }
    return null;
  };

  return (printed) => {
    const path = posix.normalize(
      printed
        .replace(/^file:\/\//, "")
        .replaceAll("\\", "/")
        .replace(LINE_AND_COLUMN, ""),
    );
    if (/^(?:\/|[A-Za-z]:\/)/.test(path)) return absoluteFile(path);
    const tail = path.replace(/^(?:\.\.\/)+/, "");
    const matches = (byName.get(posix.basename(tail)) ?? []).filter(
      (file) => file === tail || file.endsWith(`/${tail}`),
    );
    return matches.length === 1 ? matches[0]! : null;
  };
}
