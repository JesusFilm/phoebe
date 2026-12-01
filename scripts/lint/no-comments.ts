import { definePlugin, defineRule } from "vite-plus/lint/plugins";
import type { Comment, Context } from "vite-plus/lint/plugins";

const LICENSE = /copyright|licen[cs]e|SPDX-License-Identifier/i;
const LINK = /https?:\/\/[a-z0-9][\w-]*(?:\.[\w-]+)+/i;

const DIRECTIVES = [
  /^\s*(?:eslint|oxlint)-disable(?:-next-line|-line)?\s+[\w@]/,
  /^\s*(?:eslint|oxlint)-enable\b/,
  /^\s*@ts-expect-error\b\s*(?:[-:–—]+\s*)?\S/,
  /^\s*prettier-ignore\b/,
  /^\/\s*<reference\s/,
  /^\s*@vite-ignore\b/,
  /^\s*[@#]__PURE__\s*$/,
  /^\s*(?:v8|c8|istanbul)\s+ignore\b/,
  /^\s*\*?\s*@jsxImportSource\s+\S/,
  /^\s*\*?\s*@vitest-environment\s+\S/,
  /^\s*@ts-check\s*$/,
  /gitleaks:allow/,
];

const BARE_DISABLE = /^\s*(?:eslint|oxlint)-disable(?:-next-line|-line)?\s*(?:--.*)?$/;
const TS_IGNORE = /^\s*@ts-ignore\b/;
const BARE_EXPECT_ERROR = /^\s*@ts-expect-error\s*$/;

const MEMBER_TYPES = new Set([
  "MethodDefinition",
  "PropertyDefinition",
  "AccessorProperty",
  "TSAbstractMethodDefinition",
  "TSAbstractPropertyDefinition",
  "TSAbstractAccessorProperty",
  "TSIndexSignature",
]);

const SIGNATURE_TYPES = new Set([
  "TSPropertySignature",
  "TSMethodSignature",
  "TSIndexSignature",
  "TSCallSignatureDeclaration",
  "TSConstructSignatureDeclaration",
]);

interface AnyNode {
  type: string;
  start: number;
  parent?: AnyNode | null;
  id?: { name?: string } | null;
  key?: { type: string } | null;
  accessibility?: string | null;
  declarations?: { id: { name?: string } }[];
  specifiers?: { local: { name?: string; value?: string } }[];
  source?: unknown;
  declaration?: (AnyNode & { name?: string }) | null;
  body?: AnyNode[] | AnyNode;
}

const JS_FILE = /\.[cm]?jsx?$/;
const TYPE_TAG =
  /^@(?:import|type|typedef|param|returns?|template|satisfies|callback|overload|property|this|enum)\b/;

const isDirective = (c: Comment) => DIRECTIVES.some((re) => re.test(c.value));

function isJsTypeAnnotation(filename: string, c: Comment): boolean {
  if (!JS_FILE.test(filename) || c.type !== "Block" || !c.value.startsWith("*")) return false;
  const lines = c.value
    .split("\n")
    .map((line) => line.replace(/^\s*\*+\s?/, "").trim())
    .filter(Boolean);
  let depth = 0;
  for (const line of lines) {
    if (depth === 0 && !TYPE_TAG.test(line)) return false;
    for (const ch of line) depth += ch === "{" ? 1 : ch === "}" ? -1 : 0;
  }
  return lines.length > 0;
}

function locallyExported(program: AnyNode): Set<string> {
  const names = new Set<string>();
  for (const stmt of program.body as AnyNode[]) {
    if (stmt.type === "ExportNamedDeclaration" && !stmt.source) {
      for (const s of stmt.specifiers ?? []) {
        const name = s.local.name ?? s.local.value;
        if (name) names.add(name);
      }
    }
    if (stmt.type === "ExportDefaultDeclaration" && stmt.declaration?.type === "Identifier") {
      if (stmt.declaration.name) names.add(stmt.declaration.name);
    }
  }
  return names;
}

function declaredNames(node: AnyNode): string[] {
  if (node.type === "VariableDeclaration") {
    return (node.declarations ?? []).flatMap((d) => (d.id.name ? [d.id.name] : []));
  }
  return node.id?.name ? [node.id.name] : [];
}

function isExportedDeclaration(node: AnyNode | null | undefined, exported: Set<string>): boolean {
  if (!node) return false;
  const parent = node.parent;
  if (parent?.type === "ExportNamedDeclaration" || parent?.type === "ExportDefaultDeclaration") {
    return true;
  }
  if (parent?.type === "TSModuleBlock") return isExportedDeclaration(parent.parent, exported);
  if (parent?.type !== "Program") return false;
  return declaredNames(node).some((n) => exported.has(n));
}

function documentsPublicApi(target: AnyNode, exported: Set<string>): boolean {
  const t = target.type;
  if (
    t === "ExportNamedDeclaration" ||
    t === "ExportDefaultDeclaration" ||
    t === "TSExportAssignment"
  ) {
    return true;
  }
  if (target.parent?.type === "Program" || target.parent?.type === "TSModuleBlock") {
    return isExportedDeclaration(target, exported);
  }
  if (MEMBER_TYPES.has(t) && target.parent?.type === "ClassBody") {
    if (target.accessibility === "private" || target.key?.type === "PrivateIdentifier")
      return false;
    return isExportedDeclaration(target.parent.parent, exported);
  }
  if (SIGNATURE_TYPES.has(t)) {
    let up = target.parent;
    while (up && up.type !== "TSInterfaceDeclaration" && up.type !== "TSTypeAliasDeclaration") {
      up = up.parent;
    }
    return isExportedDeclaration(up, exported);
  }
  if (t === "TSEnumMember") {
    let up = target.parent;
    while (up && up.type !== "TSEnumDeclaration") up = up.parent;
    return isExportedDeclaration(up, exported);
  }
  return false;
}

function outermostStartingAt(node: AnyNode, start: number): AnyNode {
  let n = node;
  while (n.parent && n.parent.type !== "Program" && n.parent.start === start) n = n.parent;
  return n;
}

function isPublicDoc(context: Context, comment: Comment, exported: Set<string>): boolean {
  if (comment.type !== "Block" || !comment.value.startsWith("*")) return false;
  const next = context.sourceCode.getTokenOrCommentAfter(comment);
  if (!next || next.type === "Line" || next.type === "Block") return false;
  const node = context.sourceCode.getNodeByRangeIndex(next.start) as unknown as AnyNode | null;
  if (!node) return false;
  return documentsPublicApi(outermostStartingAt(node, next.start), exported);
}

function ownLineGroups(context: Context, comments: Comment[]): Comment[][] {
  const text = context.sourceCode.text;
  const groups: Comment[][] = [];
  let prevEndLine = -2;
  for (const c of comments) {
    const lineStart = text.lastIndexOf("\n", c.start - 1) + 1;
    const ownLine = text.slice(lineStart, c.start).trim() === "";
    const standalone = c.type === "Line" && ownLine && !isDirective(c);
    const last = groups.at(-1);
    if (standalone && last && last[0].type === "Line" && c.loc.start.line === prevEndLine + 1) {
      last.push(c);
    } else {
      groups.push([c]);
    }
    prevEndLine = standalone ? c.loc.end.line : -2;
  }
  return groups;
}

function failureMessage(c: Comment): string {
  if (TS_IGNORE.test(c.value)) return "tsIgnore";
  if (BARE_EXPECT_ERROR.test(c.value)) return "bareExpectError";
  if (BARE_DISABLE.test(c.value)) return "bareDisable";
  return "notAllowed";
}

/**
 * Fails every comment that is not a license header, a tool directive, a doc comment on a
 * public API, or a link. The rule is the "No comments" section of AGENTS.md.
 */
export const noComments = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Allow only license headers, tool directives, public-API doc comments and links.",
    },
    messages: {
      notAllowed:
        "Comment is not a license header, tool directive, doc comment on an exported API, or link. Delete it; if it explains a surprise, reshape the code instead.",
      tsIgnore: "Use @ts-expect-error with a reason instead of @ts-ignore, or fix the type.",
      bareExpectError: "@ts-expect-error needs a reason after it.",
      bareDisable: "A lint suppression must name the rules it disables.",
    },
  },
  create(context) {
    return {
      Program(program) {
        const comments = context.sourceCode
          .getAllComments()
          .filter((c) => c.type === "Line" || c.type === "Block");
        if (comments.length === 0) return;
        const exported = locallyExported(program as unknown as AnyNode);
        const firstToken = context.sourceCode.getFirstToken(program);
        const headerEnd = firstToken ? firstToken.start : Number.POSITIVE_INFINITY;

        for (const group of ownLineGroups(context, comments)) {
          const inHeader = group[0].end <= headerEnd;
          if (inHeader && group.some((c) => LICENSE.test(c.value))) continue;
          if (group.length > 1 && group.some((c) => LINK.test(c.value))) continue;
          for (const c of group) {
            if (isDirective(c) || isJsTypeAnnotation(context.filename, c)) continue;
            if (LINK.test(c.value) || isPublicDoc(context, c, exported)) continue;
            context.report({ loc: c.loc, messageId: failureMessage(c) });
          }
        }
      },
    };
  },
});

export default definePlugin({
  meta: { name: "phoebe" },
  rules: { "no-comments": noComments },
});
