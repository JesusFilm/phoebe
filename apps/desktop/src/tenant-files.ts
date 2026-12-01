import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { DEFAULT_TENANT_CONFIG_DIR, readConfigDir } from "../../../bootstrap/config-dir.ts";
import {
  governingConfigPath,
  TENANT_CONFIG_FILE,
  TENANT_ENV_FILE,
} from "../../../bootstrap/tenants.ts";
import { editConfigGetField } from "../../../src/config-handle.ts";

export type TenantFiles = {
  /** The config at the tenant's root: the whole config, or a pointer to it. */
  rootConfigPath: string;
  /** The config the tenant runs on. `rootConfigPath` unless that is a pointer. */
  configPath: string;
  /** The `.env` the tenant's engine is handed. */
  envPath: string;
};

export type TenantFilesDeps = {
  exists?: (file: string) => boolean;
  read?: (file: string) => string;
};

/** The files the tenant in `tenantDir` runs on. Never throws: an unreadable root answers itself. */
export function tenantFilesOf(tenantDir: string, deps: TenantFilesDeps = {}): TenantFiles {
  const exists = deps.exists ?? existsSync;
  const read = deps.read ?? ((file: string) => readFileSync(file, "utf8"));
  const rootConfigPath = path.join(tenantDir, TENANT_CONFIG_FILE);

  let source: string | null = null;
  try {
    if (exists(rootConfigPath)) source = read(rootConfigPath);
  } catch {
    source = null;
  }

  const configDir = configDirOf(source);
  return {
    rootConfigPath,
    configPath: governingConfigPath({
      dir: tenantDir,
      configDir,
      rootDeclaresSlug: declaresSlug(source),
      exists,
    }),
    envPath:
      configDir === DEFAULT_TENANT_CONFIG_DIR
        ? path.join(tenantDir, TENANT_ENV_FILE)
        : path.join(tenantDir, configDir, TENANT_ENV_FILE),
  };
}

function configDirOf(source: string | null): string {
  if (source === null) return DEFAULT_TENANT_CONFIG_DIR;
  const field = editConfigGetField(source, "configDir");
  if (!field.ok || !field.found || typeof field.literal !== "string") {
    return DEFAULT_TENANT_CONFIG_DIR;
  }
  try {
    return readConfigDir({ configDir: field.literal }).trim();
  } catch {
    return DEFAULT_TENANT_CONFIG_DIR;
  }
}

function declaresSlug(source: string | null): boolean {
  if (source === null) return false;
  const field = editConfigGetField(source, "repoSlug");
  if (!field.ok || !field.found) return false;
  return typeof field.literal !== "string" || field.literal.trim().length > 0;
}
