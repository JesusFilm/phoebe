/**
 * Which of the two writers took the value.
 *
 * `container` is `phoebe secret set` inside the running container — the tenant
 * secret store on the data volume (#504). `host-env` is the deployment `.env`
 * beside `phoebe.config.ts` on this machine.
 */
export type SecretWriter = "container" | "host-env";

/** One local `secret set`, finished. */
export type SecretSetOutcome = {
  /** The key that was set. The value is nowhere on this type. */
  key: string;
  /** The tenant it was set for, or null when the write was not tenant scope. */
  tenant: string | null;
  writer: SecretWriter;
  /** Where the value landed, in the words the operator would use to find it. */
  target: string;
  at: string;
};
