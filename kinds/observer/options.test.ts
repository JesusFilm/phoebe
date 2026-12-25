import { describe, expect, test } from "vite-plus/test";
import { resolveConfig, type PipelinesField } from "../../src/config-schema.ts";
import { OBSERVER_OPTION_DEFAULTS, resolveObserverOptions } from "./options.ts";

const at = "pipelines.observe.kinds.observer";

const OBSERVE: PipelinesField = {
  observe: { kinds: { observer: { path: "phoebe-agent/kinds/observer" } } },
};
const BENCH: PipelinesField = {
  bench: { kinds: { bench: { path: "phoebe-agent/kinds/bench", suite: "bench/suite.json" } } },
};

function configWith(pipelines: PipelinesField) {
  return resolveConfig({
    repoSlug: "acme/widget",
    repoUrl: "https://github.com/acme/widget.git",
    installCommand: "npm ci",
    checkCommand: "npm run check",
    testCommand: "npm test",
    pipelines,
  });
}

const withBench = configWith({ ...OBSERVE, ...BENCH });

describe("resolveObserverOptions", () => {
  test("no block, or an empty one, is the defaults: no schedule, 14d, PR mode, 3, no bench", () => {
    expect(resolveObserverOptions(undefined, at, withBench)).toEqual(OBSERVER_OPTION_DEFAULTS);
    expect(resolveObserverOptions({}, at, withBench)).toEqual({
      every: null,
      lookback: "14d",
      mode: "pr",
      maxProposals: 3,
      bench: false,
    });
  });

  test("takes every field", () => {
    expect(
      resolveObserverOptions(
        { every: "7d", lookback: "30d", mode: "pr", maxProposals: 5, bench: true },
        at,
        withBench,
      ),
    ).toEqual({ every: "7d", lookback: "30d", mode: "pr", maxProposals: 5, bench: true });
  });

  test("an unknown option fails, naming the path and the options there are", () => {
    expect(() => resolveObserverOptions({ evry: "7d" }, at, withBench)).toThrow(
      `${at}: unknown option \`evry\`. Expected one of: every, lookback, mode, maxProposals, bench.`,
    );
  });

  test("`mode` takes pr or issues and nothing else", () => {
    expect(resolveObserverOptions({ mode: "pr" }, at, withBench).mode).toBe("pr");
    expect(resolveObserverOptions({ mode: "issues" }, at, withBench).mode).toBe("issues");
    expect(() => resolveObserverOptions({ mode: "both" }, at, withBench)).toThrow(
      '`mode` must be "pr" or "issues" — got "both".',
    );
  });

  test("bad periods and counts fail", () => {
    expect(() => resolveObserverOptions({ every: "weekly" }, at, withBench)).toThrow(
      "`every` must be",
    );
    expect(() => resolveObserverOptions({ every: "0d" }, at, withBench)).toThrow("`every` must be");
    expect(() => resolveObserverOptions({ lookback: "2 weeks" }, at, withBench)).toThrow(
      "`lookback` must be",
    );
    expect(() => resolveObserverOptions({ lookback: "0h" }, at, withBench)).toThrow(
      "`lookback` must be",
    );
    expect(() => resolveObserverOptions({ maxProposals: 0 }, at, withBench)).toThrow(
      "`maxProposals` must be a positive integer",
    );
    expect(() => resolveObserverOptions({ maxProposals: 1.5 }, at, withBench)).toThrow(
      "`maxProposals`",
    );
  });

  test("`bench` takes a boolean and nothing else", () => {
    expect(resolveObserverOptions({ bench: false }, at, withBench).bench).toBe(false);
    expect(() => resolveObserverOptions({ bench: "yes" }, at, withBench)).toThrow(
      `${at}: \`bench\` must be a boolean — got "yes".`,
    );
  });

  test("`bench: true` needs a pipeline that declares the bench kind", () => {
    const without = configWith(OBSERVE);
    expect(() => resolveObserverOptions({ bench: true }, at, without)).toThrow(
      `${at}: \`bench: true\` needs a pipeline that declares the \`bench\` kind, and none does.`,
    );
    expect(resolveObserverOptions({ bench: false }, at, without).bench).toBe(false);
  });

  test("`bench: true` needs PR mode", () => {
    expect(() => resolveObserverOptions({ bench: true, mode: "issues" }, at, withBench)).toThrow(
      `${at}: \`bench: true\` needs \`mode: "pr"\``,
    );
    expect(resolveObserverOptions({ bench: false, mode: "issues" }, at, withBench).mode).toBe(
      "issues",
    );
  });

  test("a block that is not an object fails", () => {
    expect(() => resolveObserverOptions("7d", at, withBench)).toThrow("options must be an object");
  });
});
