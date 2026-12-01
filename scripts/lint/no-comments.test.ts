import { describe, it } from "vite-plus/test";
import { RuleTester } from "vite-plus/lint/plugins-dev";
import { noComments } from "./no-comments.ts";

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } });

const keep = (name: string, code: string, filename = "file.ts") => ({ name, code, filename });
const kill = (name: string, code: string, messageId = "notAllowed", filename = "file.ts") => ({
  name,
  code,
  filename,
  errors: [{ messageId }],
});

tester.run("no-comments", noComments, {
  valid: [
    keep("hashbang", "#!/usr/bin/env node\nexport const a = 1;"),
    keep("license header", "// Copyright 2026 Example Inc.\nexport const a = 1;"),
    keep(
      "SPDX header spanning several lines",
      "// Example tool\n// SPDX-License-Identifier: MIT\nexport const a = 1;",
    ),
    keep(
      "block license header",
      "/*\n * Licensed under the MIT License.\n */\nexport const a = 1;",
    ),
    keep("doc on an exported function", "/** Adds. */\nexport function add() {}"),
    keep("doc on an exported const", "/** The answer. */\nexport const answer = 42;"),
    keep("doc on a default export", "/** The default. */\nexport default function main() {}"),
    keep(
      "doc on a declaration exported by name",
      "/** Later. */\nconst later = 1;\nexport { later };",
    ),
    keep(
      "doc on a member of an exported class",
      "export class Box {\n  /** The width. */\n  width = 1;\n  /** Grows. */\n  grow() {}\n}",
    ),
    keep(
      "doc on a member of an exported interface",
      "export interface Shape {\n  /** The side count. */\n  sides: number;\n}",
    ),
    keep(
      "doc on a member of an exported type",
      "export type Shape = {\n  /** The side count. */\n  sides: number;\n};",
    ),
    keep("doc on a member of an exported enum", "export enum Tone {\n  /** Loud. */\n  Loud,\n}"),
    keep("eslint-disable naming a rule", "// eslint-disable-next-line no-console\nconsole.log(1);"),
    keep("oxlint-disable naming a rule", "/* oxlint-disable no-console */\nconsole.log(1);"),
    keep(
      "ts-expect-error with a reason",
      "// @ts-expect-error the fixture is wrong on purpose\nconst a: number = '1';",
    ),
    keep("prettier-ignore", "// prettier-ignore\nconst grid = [1,0,\n  0,1];"),
    keep("triple-slash reference", '/// <reference types="node" />\nexport {};'),
    keep("vite-ignore", "export const load = (p: string) => import(/* @vite-ignore */ p);"),
    keep("pure annotation", "export const v = /* @__PURE__ */ make();"),
    keep("coverage directive", "/* c8 ignore next */\nexport const a = 1;"),
    keep("vitest environment", "// @vitest-environment jsdom\nexport {};"),
    keep("gitleaks allow", 'const token = "fake"; // gitleaks:allow'),
    keep("a URL", "// https://github.com/oxc-project/oxc/issues/1\nconst a = 1;"),
    keep(
      "a URL inside a run of line comments",
      "// The registry drops the header on redirects:\n// https://example.com/issues/12\nconst a = 1;",
    ),
    keep(
      "a type annotation in a JS file",
      "/** @type {const} */\nconst a = ['x'];\n/**\n * @typedef {{\n *   x: string,\n * }} Shape\n */",
      "file.mjs",
    ),
    keep("ts-check in a JS file", "// @ts-check\nexport const a = 1;", "file.mjs"),
  ],
  invalid: [
    kill("a plain line comment", "// narration\nconst a = 1;"),
    kill("a trailing comment", "const a = 1; // narration"),
    kill("a block comment", "/* narration */\nconst a = 1;"),
    kill("doc on a non-exported function", "/** Helper. */\nfunction helper() {}"),
    kill(
      "doc inside an exported function",
      "export function f() {\n  /** Local. */\n  const a = 1;\n}",
    ),
    kill(
      "doc on a member of a non-exported class",
      "class Box {\n  /** The width. */\n  width = 1;\n}\nexport const b = new Box();",
    ),
    kill(
      "doc on a private member of an exported class",
      "export class Box {\n  /** Hidden. */\n  private width = 1;\n}",
    ),
    kill("doc on a non-exported type", "/** Internal. */\ntype Shape = { sides: number };"),
    kill("a TODO without a link", "// TODO: tidy this\nexport const a = 1;"),
    kill("commented-out code", "// const old = 1;\nexport const a = 1;"),
    kill("a section banner", "// ---------- helpers ----------\nexport const a = 1;"),
    kill(
      "a license word below the header",
      "export const a = 1;\n// the license file is read here",
    ),
    kill(
      "a JSX comment",
      "export const A = () => <div>{/* narration */}</div>;",
      "notAllowed",
      "file.tsx",
    ),
    kill("ts-ignore", "// @ts-ignore\nconst a: number = '1';", "tsIgnore"),
    kill(
      "ts-expect-error without a reason",
      "// @ts-expect-error\nconst a: number = '1';",
      "bareExpectError",
    ),
    kill(
      "eslint-disable without a rule",
      "// eslint-disable-next-line\nconsole.log(1);",
      "bareDisable",
    ),
    kill("oxlint-disable without a rule", "/* oxlint-disable */\nconsole.log(1);", "bareDisable"),
    kill(
      "eslint-disable with only a reason",
      "// eslint-disable-line -- trust me\nconsole.log(1);",
      "bareDisable",
    ),
    kill(
      "a URL placeholder that is not a link",
      "// `https://<host>` is what we accept\nconst a = 1;",
    ),
    kill(
      "prose beside a type annotation in a JS file",
      "/**\n * Adds.\n * @param {number} a\n */\nfunction add(a) { return a; }",
      "notAllowed",
      "file.mjs",
    ),
    kill("a type tag in a TS file", "/** @type {number} */\nconst a = 1;"),
  ],
});
