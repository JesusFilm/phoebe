/** Redacts a stream chunk by chunk, holding back only an end that could be the start of a token. */
export type StreamRedactor = {
  push(chunk: string): string;
  flush(): string;
};

/** Replaces every one of `tokens` in `text`. */
export function redactTokens(tokens: readonly string[], text: string): string {
  return tokens.reduce((redacted, token) => redacted.replaceAll(token, "[redacted]"), text);
}

function heldLength(tokens: readonly string[], text: string): number {
  let held = 0;
  for (const token of tokens) {
    for (let length = Math.min(token.length - 1, text.length); length > held; length -= 1) {
      if (text.endsWith(token.slice(0, length))) held = length;
    }
  }
  return held;
}

/** A {@link StreamRedactor} for `tokens`, so one split across two chunks is still replaced. */
export function streamRedactor(tokens: readonly string[]): StreamRedactor {
  let held = "";
  return {
    push(chunk) {
      const text = redactTokens(tokens, `${held}${chunk}`);
      const end = text.length - heldLength(tokens, text);
      held = text.slice(end);
      return text.slice(0, end);
    },
    flush() {
      const rest = held;
      held = "";
      return rest;
    },
  };
}
