import type { PhoebeConfig } from "./config-schema.ts";

let resolved: PhoebeConfig | null = null;

/** Install the resolved config. Idempotent — later calls replace the prior value. */
export function setResolvedConfig(next: PhoebeConfig): void {
  resolved = next;
}

/** For test isolation: clear the installed config back to the "not installed" state. */
export function clearResolvedConfig(): void {
  resolved = null;
}

/** Whether a resolved config has been installed. */
export function hasResolvedConfig(): boolean {
  return resolved !== null;
}

export const config: PhoebeConfig = new Proxy({} as PhoebeConfig, {
  get(_target, prop) {
    if (resolved === null) {
      throw new Error(
        `Attempted to read config.${String(prop)} before the resolved config was installed. ` +
          `The Phoebe CLI (src/cli.ts) installs it after loading phoebe.config.ts; ` +
          `tests install a sample via src/test-setup.ts (wired from vite.config.ts).`,
      );
    }
    return resolved[prop as keyof PhoebeConfig];
  },
  ownKeys() {
    if (resolved === null) return [];
    return Reflect.ownKeys(resolved);
  },
  getOwnPropertyDescriptor(_target, prop) {
    if (resolved === null) return undefined;
    return Reflect.getOwnPropertyDescriptor(resolved, prop);
  },
  has(_target, prop) {
    if (resolved === null) return false;
    return prop in resolved;
  },
});
