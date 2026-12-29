import { homedir } from "node:os";
import { join } from "node:path";
import type { ProviderName } from "../config-schema.ts";

/**
 * The login file each provider CLI reads when it holds no key, relative to
 * `HOME`. Only the ones this repo documents: a provider absent here signs in
 * with its key or not at all, as far as Phoebe's checks are concerned.
 */
export const PROVIDER_LOGIN_FILES: Partial<Record<ProviderName, string>> = {
  claude: join(".claude", ".credentials.json"),
  codex: join(".codex", "auth.json"),
  grok: join(".grok", "auth.json"),
};

/** The command that creates a provider's login file from inside the container. */
export const PROVIDER_LOGIN_COMMANDS: Partial<Record<ProviderName, string>> = {
  grok: "grok login --device-code",
};

/**
 * Where a provider's login file is when the agent child's `HOME` is `home`, or
 * null for a provider without one. An unset `HOME` falls back to the user's home
 * directory, which is where the provider CLI would look in that case too.
 */
export function loginFilePath(provider: ProviderName, home: string | undefined): string | null {
  const file = PROVIDER_LOGIN_FILES[provider];
  if (file === undefined) return null;
  return join(home === undefined || home === "" ? homedir() : home, file);
}
