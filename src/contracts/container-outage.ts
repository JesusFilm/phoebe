/**
 * Why a tenant's own container cannot be used:
 * - `not-answering`: nothing answers there.
 * - `restarting`: it starts again and again.
 * - `key`: its key is not the engine's.
 * - `too-old`: its runner is older than the engine accepts.
 * - `image`: its image is missing something that units need.
 */
export type ContainerReason = "not-answering" | "restarting" | "key" | "too-old" | "image";

/** What is wrong with a tenant's own container, and what to do about it. */
export type ContainerOutage = {
  reason: ContainerReason;
  /** What is wrong, in whole sentences. */
  problem: string;
  /** What a person can do about it, in whole sentences. */
  fix: string;
  /** Since when the engine has had no connection to the container. */
  since: string;
};
