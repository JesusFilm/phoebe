function closingBracket(pattern: string, open: number): number {
  const first = pattern[open + 1] === "!" || pattern[open + 1] === "^" ? open + 2 : open + 1;
  return pattern.indexOf("]", first + 1);
}

function literal(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
}

function bracketSource(group: string): string {
  const body = group.slice(1, -1).replaceAll("\\", "\\\\").replaceAll("[", "\\[");
  const oneChar = `(?!/)[${body.replace(/^!/, "^")}]`;
  try {
    new RegExp(oneChar);
    return `(?:${oneChar}|${literal(group)})`;
  } catch {
    return literal(group);
  }
}

function skipQuoted(pattern: string, at: number): number {
  if (pattern[at] === "\\") return at + 1;
  if (pattern[at] !== "[") return at;
  const close = closingBracket(pattern, at);
  return close === -1 ? at : close;
}

function braceGroup(pattern: string, open: number): { end: number; options: string[] } | null {
  const options: string[] = [];
  let depth = 0;
  let from = open + 1;
  for (let i = open; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === "{") depth++;
    else if (char === "}") depth--;
    else i = skipQuoted(pattern, i);
    if ((char === "," && depth === 1) || depth === 0) {
      options.push(pattern.slice(from, i));
      from = i + 1;
    }
    if (depth === 0) return options.length > 1 ? { end: i, options } : null;
  }
  return null;
}

function expandBraces(pattern: string): string[] {
  for (let i = 0; i < pattern.length; i++) {
    const group = pattern[i] === "{" ? braceGroup(pattern, i) : null;
    if (group !== null) {
      const [before, after] = [pattern.slice(0, i), pattern.slice(group.end + 1)];
      return group.options.flatMap((option) => expandBraces(`${before}${option}${after}`));
    }
    i = skipQuoted(pattern, i);
  }
  return [pattern];
}

function globRegExp(pattern: string): RegExp {
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    const atSegmentStart = i === 0 || pattern[i - 1] === "/";
    if (char === "\\" && i + 1 < pattern.length) {
      source += literal(pattern[++i]!);
    } else if (atSegmentStart && pattern.startsWith("**/", i)) {
      source += "(?:.*/)?";
      i += 2;
    } else if (char === "*") {
      let end = i;
      while (pattern[end + 1] === "*") end++;
      const wholeSegment = atSegmentStart && end > i && end === pattern.length - 1;
      source += wholeSegment ? ".*" : "[^/]*";
      i = end;
    } else if (char === "?") {
      source += "[^/]";
    } else if (char === "[" && closingBracket(pattern, i) !== -1) {
      const close = closingBracket(pattern, i);
      source += bracketSource(pattern.slice(i, close + 1));
      i = close;
    } else {
      source += literal(char);
    }
  }
  return new RegExp(`^${source}$`, "s");
}

/**
 * The first of `patterns` that matches `path`, or null. `*` and `?` stay inside
 * one path segment, `**` crosses them, and `{a,b}` and `[a-z]` work as in a shell.
 */
export function firstMatch(path: string, patterns: readonly string[]): string | null {
  const matches = (pattern: string): boolean =>
    expandBraces(pattern).some((expanded) => globRegExp(expanded).test(path));
  return patterns.find(matches) ?? null;
}
