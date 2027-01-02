export const REDACTED = "[redacted]";

/** A key that names a secret: the env var names a store or an `.env` uses for one. */
export const SECRET_KEY =
  /TOKEN|SECRET|PASSW|PRIVATE|API_?KEY|CREDENTIAL|AUTH|_KEY$|^KEY$|NOTICE_URL/i;

/** A learned value shorter than this is not worth matching: it would blank prose. */
export const MIN_SECRET_LENGTH = 8;

const SHAPES: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\btskey-[A-Za-z0-9-]{10,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];

const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/g;
const AUTHORIZATION = /\b([Aa]uthorization:\s*(?:[A-Za-z]+\s+)?)[A-Za-z0-9._~+/=-]{8,}/g;

const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@:]*:[^\s/?#@]+@/gi;

const ASSIGNMENT =
  /\b([A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSW(?:OR)?D|PRIVATE_KEY|API_?KEY|CREDENTIALS?)[A-Z0-9_]*=)(["']?)[^\s"']+\2/g;

export type Redactor = {
  /** Learn every value of `env` whose key names a secret. */
  learnEnv: (env: Readonly<Record<string, string | undefined>>) => void;
  /** Learn values outright: a store's, a minted token. */
  learn: (values: Iterable<string | undefined | null>) => void;
  /**
   * Learn a token that stops working at `expiresAt`, in epoch milliseconds. It
   * is forgotten once it expires, so a deployment that mints for weeks does not
   * match every line against every token it ever held.
   */
  learnUntil: (token: string, expiresAt: number) => void;
  /** One line, with everything learned and every shape replaced. */
  redact: (line: string) => string;
  /** How many values are learned, for a test and a log line. */
  size: () => number;
};

export function createRedactor(now: () => number = Date.now): Redactor {
  const known = new Map<string, number>();
  let compiled: RegExp | null = null;
  let dirty = false;

  const add = (value: string, expiresAt = Infinity): void => {
    for (const piece of [value, ...value.split(/\r?\n/)]) {
      const trimmed = piece.trim();
      if (trimmed.length < MIN_SECRET_LENGTH) continue;
      const held = known.get(trimmed);
      if (held === undefined) dirty = true;
      known.set(trimmed, Math.max(held ?? expiresAt, expiresAt));
    }
  };

  const forgetExpired = (): void => {
    const nowMs = now();
    for (const [value, expiresAt] of known) {
      if (expiresAt > nowMs) continue;
      known.delete(value);
      dirty = true;
    }
  };

  const pattern = (): RegExp | null => {
    if (dirty || compiled === null) {
      dirty = false;
      if (known.size === 0) {
        compiled = null;
      } else {
        const sorted = [...known.keys()].sort((a, b) => b.length - a.length);
        compiled = new RegExp(sorted.map(escape).join("|"), "g");
      }
    }
    return compiled;
  };

  return {
    learnEnv(env) {
      for (const [key, value] of Object.entries(env)) {
        if (typeof value === "string" && SECRET_KEY.test(key)) add(value);
      }
    },
    learn(values) {
      for (const value of values) if (typeof value === "string") add(value);
    },
    learnUntil(token, expiresAt) {
      forgetExpired();
      add(token, expiresAt);
    },
    redact(line) {
      let out = line;
      const learned = pattern();
      if (learned !== null) out = out.replace(learned, REDACTED);
      for (const shape of SHAPES) out = out.replace(shape, REDACTED);
      out = out.replace(URL_USERINFO, `$1${REDACTED}@`);
      out = out.replace(BEARER, `$1${REDACTED}`);
      out = out.replace(AUTHORIZATION, `$1${REDACTED}`);
      out = out.replace(ASSIGNMENT, `$1${REDACTED}`);
      return out;
    },
    size: () => known.size,
  };
}

const SHAPES_ONLY = createRedactor();

/**
 * Text with every secret *shape* replaced: the token prefixes, URL credentials,
 * bearer headers and `KEY=value` assignments. For a writer that holds no learned
 * values — a crash report, an issue filed from someone else's crash — and must
 * still never carry a credential off the box.
 */
export function redactSecretShapes(text: string): string {
  return SHAPES_ONLY.redact(text);
}

function escape(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}
