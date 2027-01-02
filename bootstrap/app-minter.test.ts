import { describe, expect, test } from "vite-plus/test";
import { createAppMinter, liveLeases, SPAWN_TOKEN_MIN_LIFE_MS } from "./app-minter.ts";
import type { MintedToken } from "./github-app.ts";

const MINUTE = 60_000;
const BUDGET = 57 * MINUTE;

function minterAt(start: number) {
  const clock = { now: start };
  const minted: string[] = [];
  const heard: MintedToken[] = [];
  const failures: Error[] = [];
  const minter = createAppMinter({
    identity: { login: "phoebe[bot]", gitName: "phoebe[bot]", gitEmail: "1+phoebe[bot]@x.test" },
    mintToken: async (slug) => {
      const failure = failures.shift();
      if (failure !== undefined) throw failure;
      minted.push(slug);
      return { token: `token-${minted.length}`, expiresAt: clock.now + 60 * MINUTE };
    },
    onMint: (token) => heard.push(token),
    now: () => clock.now,
  });
  return { clock, minted, heard, failures, minter };
}

describe("createAppMinter", () => {
  test("answers the cached token while it lasts long enough, and mints when it does not", async () => {
    const { clock, minted, minter } = minterAt(0);
    expect((await minter.lease("acme/widget", BUDGET)).token).toBe("token-1");
    clock.now = 3 * MINUTE;
    expect((await minter.lease("acme/widget", BUDGET)).token).toBe("token-1");
    clock.now += 1;
    expect((await minter.lease("acme/widget", BUDGET)).token).toBe("token-2");
    expect(minted).toHaveLength(2);
  });

  test("a spawn takes a token the lease would replace", async () => {
    const { clock, minted, minter } = minterAt(0);
    await minter.lease("acme/widget", BUDGET);
    clock.now = 60 * MINUTE - SPAWN_TOKEN_MIN_LIFE_MS;
    expect((await minter.credentials("acme/widget")).GH_TOKEN).toBe("token-1");
    clock.now += 1;
    expect((await minter.credentials("acme/widget")).GH_TOKEN).toBe("token-2");
    expect(minted).toHaveLength(2);
  });

  test("callers that ask at the same time share one mint, and each slug has its own", async () => {
    const { minted, minter } = minterAt(0);
    const [spawn, work, intake, other] = await Promise.all([
      minter.credentials("acme/widget"),
      minter.lease("acme/widget", BUDGET),
      minter.lease("acme/widget", BUDGET),
      minter.lease("acme/gadget", BUDGET),
    ]);
    expect([spawn.GH_TOKEN, work.token, intake.token]).toEqual(["token-1", "token-1", "token-1"]);
    expect(other.token).toBe("token-2");
    expect(minted).toEqual(["acme/widget", "acme/gadget"]);
  });

  test("a failed mint rejects every caller that shared it, and the next call mints again", async () => {
    const { minted, failures, minter } = minterAt(0);
    failures.push(new Error("503"));
    const shared = await Promise.allSettled([
      minter.lease("acme/widget", BUDGET),
      minter.lease("acme/widget", BUDGET),
    ]);
    expect(shared.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    expect((await minter.lease("acme/widget", BUDGET)).token).toBe("token-1");
    expect(minted).toHaveLength(1);
  });

  test("a life no token can have is answered with the one just minted", async () => {
    const { minter } = minterAt(0);
    expect((await minter.lease("acme/widget", 90 * MINUTE)).token).toBe("token-1");
  });

  test("every mint is heard, and doctor's leases hold the newest token", async () => {
    const { clock, heard, minter } = minterAt(0);
    await minter.credentials("acme/widget");
    clock.now = 20 * MINUTE;
    await minter.lease("acme/widget", BUDGET);
    expect(heard.map(({ token }) => token)).toEqual(["token-1", "token-2"]);
    expect(minter.leases()).toEqual({ "acme/widget": "token-2" });
  });
});

describe("the leases a doctor run is handed (#507 §5)", () => {
  const now = Date.parse("2026-05-05T00:00:00.000Z");

  test("every live mint, keyed by the slug it was minted for", () => {
    const cache = new Map([
      ["acme/widget", { token: "ghs_one", expiresAt: now + 60_000 }],
      ["acme/gadget", { token: "ghs_two", expiresAt: now + 60_000 }],
    ]);
    expect(liveLeases(cache, now)).toEqual({
      "acme/widget": "ghs_one",
      "acme/gadget": "ghs_two",
    });
  });

  test("a lapsed lease is left out rather than re-minted on doctor's account", () => {
    const cache = new Map([
      ["acme/widget", { token: "ghs_live", expiresAt: now + 60_000 }],
      ["acme/stale", { token: "ghs_expired", expiresAt: now - 1 }],
    ]);
    expect(liveLeases(cache, now)).toEqual({ "acme/widget": "ghs_live" });
  });

  test("a PAT-only fleet leases nothing, so the doctor child's env is untouched", () => {
    expect(liveLeases(new Map(), now)).toEqual({});
  });
});
