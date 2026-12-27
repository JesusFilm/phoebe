/** The six grants Phoebe needs, in the order the onboarding doc lists them. */
export type GithubGrantId =
  | "metadata"
  | "contents"
  | "pull_requests"
  | "issues"
  | "actions"
  | "workflows";

/** One grant, as the probe read it. */
export type GithubGrant = {
  id: GithubGrantId;
  /** What the checkbox on GitHub's page is called, e.g. "Contents: Read and write". */
  label: string;
  /** Why Phoebe needs it. */
  why: string;
  /**
   * `granted` and `missing` are the two answers the probe can stand behind.
   * `limited` is enough to run Phoebe with one feature off, named in `note`.
   * `unknown` is everything else: a rate limit, SSO in the way, GitHub down.
   * Never a colour, because a wrong red sends someone re-minting a token that
   * was fine.
   */
  state: "granted" | "limited" | "missing" | "unknown";
  /** The status code and, for `unknown`, what the body said. */
  detail: string;
  /** What is off and which permission turns it on, for a `limited` grant only. */
  note?: string;
};

/** What the token's prefix says it is. Only the fine-grained PAT is what Phoebe is built for. */
export type GithubTokenKind = {
  id: "fine-grained" | "classic" | "installation" | "oauth" | "unknown";
  label: string;
  /** Something worth saying about this kind, or null for the one that fits. */
  note: string | null;
};

/** The whole reading. */
export type GithubTokenVerdict = {
  /** The `owner/repo` the probes ran against. */
  slug: string;
  kind: GithubTokenKind;
  grants: GithubGrant[];
  /** Every grant answered `granted` or `limited`. */
  ok: boolean;
};
