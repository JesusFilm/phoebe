import { resolveSecretTarget, type SecretTarget } from "../src/secret-command.ts";
import { clearSecret, offCatalogueRefusal, setSecret } from "../src/secret-store.ts";
import type { SecretResponse } from "./remote-api.ts";

/** What the deployment needs to answer a secret request. */
export type SecretDeliveryDeps = {
  /** The deployment's root config: where tenant resolution starts. */
  configPath: string;
  /** The data volume's mount point — every tenant's store hangs off it. */
  dataBase: string;
  processEnv: NodeJS.ProcessEnv;
  /** Injected so a test resolves a tenant without a workspace on disk. */
  resolveTarget?: (tenant: string) => Promise<SecretTarget>;
  /**
   * A write landed. Where the doctor run and the inventory refresh hang off
   * (#507 §6): setting a key is the moment an operator wants "did it work"
   * answered, and those two are what answer it.
   */
  onWritten?: (edit: { tenant: string; key: string; editId: string; by: string }) => void;
  /** Operator-facing lines. Never carries a value. */
  log?: (message: string) => void;
};

/** One secret request, as the listener checked and stamped it. */
export type SecretRequest = {
  /** The request id, which is also the ledger entry's id. */
  id: string;
  tenant: string;
  key: string;
  /** Null clears the key. */
  value: string | null;
  /** Who asked, from the session. */
  by: string;
};

/**
 * Answer one secret request. Never throws: every path returns a receipt,
 * because a device waiting on one has nothing else to go on.
 */
export async function deliverSecret(
  request: SecretRequest,
  deps: SecretDeliveryDeps,
): Promise<SecretResponse> {
  const { tenant: tenantName, key, by } = request;
  let target: SecretTarget;
  try {
    target = await (deps.resolveTarget ?? defaultResolveTarget(deps))(tenantName);
  } catch (error) {
    return refused(tenantName, key, messageOf(error));
  }
  if (!target.settable.includes(key)) {
    return refused(tenantName, key, offCatalogueRefusal(key, target.settable));
  }

  if (request.value === null) {
    const { cleared } = clearSecret({ stateDir: target.stateDir, key, by, id: request.id });
    deps.log?.(
      `[phoebe] remote: ${by} cleared ${key} for ${target.slug} (edit ${request.id})` +
        `${cleared ? "" : " — it was not in the store"}.`,
    );
    if (cleared) deps.onWritten?.({ tenant: target.slug, key, editId: request.id, by });
    return {
      outcome: "written",
      tenant: target.slug,
      key,
      editId: request.id,
      detail: cleared
        ? `Cleared ${key}. The tenant's .env or the ambient value governs again — there is no tombstone.`
        : `${key} was not in ${target.slug}'s store, so there was nothing to clear.`,
    };
  }

  if (request.value.length === 0) {
    return refused(
      tenantName,
      key,
      `A blank is not a secret. Clearing ${key} is how you hand it back to the .env.`,
    );
  }

  const edit = setSecret({
    stateDir: target.stateDir,
    key,
    value: request.value,
    by,
    id: request.id,
  });
  deps.log?.(`[phoebe] remote: ${by} set ${key} for ${target.slug} (edit ${edit.id}).`);
  deps.onWritten?.({ tenant: target.slug, key, editId: edit.id, by });
  return {
    outcome: "written",
    tenant: target.slug,
    key,
    editId: edit.id,
    detail:
      `Wrote ${key} to ${target.slug}'s store. The pipeline that reads it relaunches on the ` +
      `supervisor's next poll; doctor is running now.`,
  };
}

function defaultResolveTarget(deps: SecretDeliveryDeps): (tenant: string) => Promise<SecretTarget> {
  return (tenant) =>
    resolveSecretTarget({
      configPath: deps.configPath,
      dataBase: deps.dataBase,
      processEnv: deps.processEnv,
      tenant,
    });
}

function refused(tenant: string, key: string, detail: string): SecretResponse {
  return { outcome: "refused", tenant, key, detail };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
