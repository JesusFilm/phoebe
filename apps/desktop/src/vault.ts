import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * What the keyring hands back from a decrypt: the plaintext, and whether it
 * wants it encrypted again under a newer key.
 */
export type Decrypted = { shouldReEncrypt: boolean; result: string };

/**
 * As much of Electron's `safeStorage` as this file touches. The async half
 * only: Electron deprecated the sync one and says it will go.
 */
export type SafeStorageLike = {
  isAsyncEncryptionAvailable: () => Promise<boolean>;
  encryptStringAsync: (plainText: string) => Promise<Buffer>;
  decryptStringAsync: (encrypted: Buffer) => Promise<Decrypted>;
};

export type BearerVault = {
  /**
   * Whether this machine can encrypt at rest. False is not an error and not a
   * refusal to run — it is the companion declining to persist, which the rail
   * reports.
   */
  persists: boolean;
  /** The bearer for one deployment, or null when there is none this machine can read. */
  read: (deploymentId: string) => Promise<string | null>;
  /** Keep a bearer across relaunches. Held in memory only when there is no keyring. */
  write: (deploymentId: string, bearer: string) => Promise<void>;
  /** Forget one bearer. Idempotent. */
  clear: (deploymentId: string) => Promise<void>;
};

/** The file in `userData` that holds the ciphertext. Never JSON, never readable. */
export const VAULT_FILENAME = "remote-bearers.bin";

/** What the rail says when there is no keyring to write to. */
export const NO_KEYRING_REASON: string =
  "This machine has no keyring the companion can encrypt to, so the pairing is not " +
  "being saved. It lasts until the companion quits.";

type Bearers = Record<string, string>;

/**
 * Resolves once the keyring has said whether it is there, so `persists` is a
 * plain answer on the vault rather than one its readers have to wait for.
 */
export async function createBearerVault(options: {
  safeStorage: SafeStorageLike;
  userDataDir: string;
  warn?: (message: string) => void;
}): Promise<BearerVault> {
  const path = join(options.userDataDir, VAULT_FILENAME);
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const persists = await options.safeStorage.isAsyncEncryptionAvailable().catch(() => false);
  const held: Bearers = {};
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = queue.then(operation);
    queue = next.catch(() => undefined);
    return next;
  };

  async function readAll(): Promise<Bearers | null> {
    if (!persists) return held;
    if (!existsSync(path)) return {};
    let decrypted: Decrypted;
    try {
      decrypted = await options.safeStorage.decryptStringAsync(readFileSync(path));
    } catch (error) {
      warn(`[phoebe] could not open the saved pairings: ${messageOf(error)}`);
      return null;
    }
    let bearers: Bearers;
    try {
      const parsed = JSON.parse(decrypted.result) as unknown;
      bearers = isBearers(parsed) ? parsed : {};
    } catch {
      return {};
    }
    if (decrypted.shouldReEncrypt) await writeAll(bearers);
    return bearers;
  }

  async function writeAll(bearers: Bearers): Promise<void> {
    if (!persists) return;
    try {
      writeFileSync(path, await options.safeStorage.encryptStringAsync(JSON.stringify(bearers)), {
        mode: 0o600,
      });
    } catch (error) {
      warn(`[phoebe] could not save the pairing: ${messageOf(error)}`);
    }
  }

  return {
    persists,

    read: (deploymentId) =>
      inTurn(async () => {
        const bearer = held[deploymentId] ?? (await readAll())?.[deploymentId];
        return typeof bearer === "string" && bearer !== "" ? bearer : null;
      }),

    write: (deploymentId, bearer) =>
      inTurn(async () => {
        if (!persists) {
          held[deploymentId] = bearer;
          return;
        }
        const saved = await readAll();
        if (saved === null) {
          held[deploymentId] = bearer;
          return;
        }
        await writeAll({ ...saved, [deploymentId]: bearer });
      }),

    clear: (deploymentId) =>
      inTurn(async () => {
        if (!persists) {
          delete held[deploymentId];
          return;
        }
        delete held[deploymentId];
        const bearers = await readAll();
        if (bearers === null || !(deploymentId in bearers)) return;
        delete bearers[deploymentId];
        if (Object.keys(bearers).length === 0) rmSync(path, { force: true });
        else await writeAll(bearers);
      }),
  };
}

function isBearers(value: unknown): value is Bearers {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((bearer) => typeof bearer === "string")
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
