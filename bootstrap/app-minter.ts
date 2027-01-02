import type { DoctorLeases } from "../src/doctor-lease.ts";
import type { AppBotIdentity, MintedToken } from "./github-app.ts";
import type { MintedCredentials } from "./tenants.ts";

/** The life a token must have left for discovery to hand it to a child at spawn. */
export const SPAWN_TOKEN_MIN_LIFE_MS = 10 * 60 * 1000;

/**
 * The deployment's one holder of GitHub App installation tokens, one per repo
 * slug. Discovery, every pipeline's credential lease and doctor all read it, so
 * a tenant's pipelines share one token and doctor sees the newest.
 */
export type AppMinter = {
  /**
   * A token for `slug` with at least `minLifeMs` left. The cached one is
   * answered when it lasts that long, and a new one is minted when it does not.
   * Callers that need a mint at the same time share it. When no token can last
   * `minLifeMs`, the answer is the one just minted. Rejects when a mint fails.
   */
  lease: (slug: string, minLifeMs: number) => Promise<MintedToken>;
  /** What a child of `slug` is spawned with: a token and the App bot's identity. */
  credentials: (slug: string) => Promise<MintedCredentials>;
  /** The newest unexpired token of each slug. */
  leases: () => DoctorLeases;
};

/** Build the {@link AppMinter}. `onMint` hears each token before any caller holds it. */
export function createAppMinter(deps: {
  identity: AppBotIdentity;
  mintToken: (slug: string) => Promise<MintedToken>;
  onMint: (minted: MintedToken) => void;
  now?: () => number;
}): AppMinter {
  const { identity, mintToken, onMint } = deps;
  const now = deps.now ?? Date.now;
  const cache = new Map<string, MintedToken>();
  const minting = new Map<string, Promise<MintedToken>>();

  const mint = async (slug: string): Promise<MintedToken> => {
    const minted = await mintToken(slug);
    onMint(minted);
    cache.set(slug, minted);
    return minted;
  };

  const lease = async (slug: string, minLifeMs: number): Promise<MintedToken> => {
    const cached = cache.get(slug);
    if (cached !== undefined && cached.expiresAt - now() >= minLifeMs) return cached;
    const underway = minting.get(slug);
    if (underway !== undefined) return underway;
    const started = mint(slug).finally(() => minting.delete(slug));
    minting.set(slug, started);
    return started;
  };

  return {
    lease,
    async credentials(slug) {
      const { token } = await lease(slug, SPAWN_TOKEN_MIN_LIFE_MS);
      return {
        GH_TOKEN: token,
        PHOEBE_GH_LOGIN: identity.login,
        GIT_AUTHOR_NAME: identity.gitName,
        GIT_AUTHOR_EMAIL: identity.gitEmail,
        GIT_COMMITTER_NAME: identity.gitName,
        GIT_COMMITTER_EMAIL: identity.gitEmail,
      };
    },
    leases: () => liveLeases(cache, now()),
  };
}

/**
 * The leases a doctor run is handed (#507 §5): the minted tokens the fleet's
 * own children are running on, keyed by the slug each was minted for.
 *
 * An expired entry is left out rather than re-minted. This is read on the way
 * to spawning a doctor child, and a mint failure there would be a doctor
 * problem caused by nothing doctor did; the tenant whose lease lapsed reports
 * what an unleased App-arm tenant has always reported, and the fleet's own
 * refresh puts the lease back within the poll.
 */
export function liveLeases(
  cache: ReadonlyMap<string, { token: string; expiresAt: number }>,
  nowMs: number,
): DoctorLeases {
  const live: DoctorLeases = {};
  for (const [slug, minted] of cache) {
    if (minted.expiresAt > nowMs) live[slug] = minted.token;
  }
  return live;
}
