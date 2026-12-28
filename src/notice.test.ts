import { createHmac } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { NOTICE_DEFAULTS, NOTICE_EVENTS, type NoticeEvent } from "./config-schema.ts";
import {
  createNoticeSender,
  noticeReason,
  noticeUrlProblem,
  postNotice,
  sampleNotice,
  type NoticeAsk,
  type NoticeTransport,
} from "./notice.ts";

const URL_VALUE = "https://hooks.example.test/in/url-path-token";
const NOW = new Date("2026-12-01T00:00:00Z");

function fetchAnswering(...answers: Array<number | Error>) {
  const seen: Array<{ url: string; init: RequestInit; headers: Headers; text: string }> = [];
  const fetchFn: typeof fetch = async (url, init) => {
    seen.push({
      url: String(url),
      init: init!,
      headers: new Headers(init!.headers),
      text: String(init!.body),
    });
    const answer = answers[Math.min(seen.length, answers.length) - 1]!;
    if (answer instanceof Error) throw answer;
    return new Response(null, { status: answer });
  };
  return { fetchFn, seen };
}

function sample() {
  return sampleNotice("acme/widget", NOW);
}

describe("postNotice", () => {
  test("signs the exact bytes it sends, the way GitHub signs a webhook", async () => {
    const received: Array<{ headers: IncomingHttpHeaders; bytes: Buffer }> = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        received.push({ headers: request.headers, bytes: Buffer.concat(chunks) });
        response.writeHead(202).end("ignored");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void server.close());
    const body = { ...sample(), ref: "naïve 計" };
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

    expect(await postNotice({ url, secret: "shared", body })).toEqual({
      ok: true,
      outcome: "HTTP 202",
      tries: 1,
    });
    const { headers, bytes } = received[0]!;
    expect(headers["x-phoebe-signature-256"]).toBe(
      `sha256=${createHmac("sha256", "shared").update(bytes).digest("hex")}`,
    );
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["x-phoebe-event"]).toBe("paused");
    const parsed = JSON.parse(bytes.toString("utf8")) as { deliveryId: string; ref: string };
    expect(headers["x-phoebe-delivery"]).toBe(parsed.deliveryId);
    expect(parsed.ref).toBe("naïve 計");
  });

  test("sends no signature header without a secret", async () => {
    const { fetchFn, seen } = fetchAnswering(200);
    await postNotice({ url: URL_VALUE, secret: null, body: sample(), fetchFn });
    expect(seen[0]!.headers.has("x-phoebe-signature-256")).toBe(false);
  });

  test("retries a 503, a 429 and a network error with the same delivery id", async () => {
    const down = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    for (const failures of [
      [503, 503],
      [429, 500],
      [down, down],
    ]) {
      const { fetchFn, seen } = fetchAnswering(...failures, 202);
      const post = { url: URL_VALUE, secret: "s", body: sample(), retryDelaysMs: [0, 0], fetchFn };
      expect(await postNotice(post)).toEqual({ ok: true, outcome: "HTTP 202", tries: 3 });
      expect(new Set(seen.map(({ headers }) => headers.get("x-phoebe-delivery"))).size).toBe(1);
      expect(new Set(seen.map(({ text }) => text)).size).toBe(1);
    }
  });

  test("does not retry any other status, and does not follow a redirect", async () => {
    for (const status of [400, 404, 302]) {
      const { fetchFn, seen } = fetchAnswering(status);
      const post = { url: URL_VALUE, secret: null, body: sample(), retryDelaysMs: [0, 0], fetchFn };
      expect(await postNotice(post)).toEqual({ ok: false, outcome: `HTTP ${status}`, tries: 1 });
      expect(seen[0]!.init.redirect).toBe("manual");
    }
  });

  test("a network error is reported by its code, never by a message that could hold the URL", async () => {
    const named = Object.assign(new TypeError(`cannot reach ${URL_VALUE}`), {
      cause: { code: "ENOTFOUND" },
    });
    for (const [error, outcome] of [
      [named, "network error (ENOTFOUND)"],
      [new TypeError(`cannot reach ${URL_VALUE}`), "network error"],
    ] as const) {
      const { fetchFn } = fetchAnswering(error);
      const post = { url: URL_VALUE, secret: null, body: sample(), retryDelaysMs: [], fetchFn };
      expect(await postNotice(post)).toEqual({ ok: false, outcome, tries: 1 });
    }
  });
});

describe("noticeUrlProblem", () => {
  test("takes an https URL, and names the variable without its value otherwise", () => {
    const problem = (value: string | undefined): string | null =>
      noticeUrlProblem(NOTICE_DEFAULTS, { PHOEBE_NOTICE_URL: value });
    expect(problem(URL_VALUE)).toBeNull();
    expect(problem(undefined)).toBe("PHOEBE_NOTICE_URL is not set");
    expect(problem(" ")).toBe("PHOEBE_NOTICE_URL is not set");
    expect(problem("url-path-token")).toBe("PHOEBE_NOTICE_URL is not a URL");
    expect(problem("http://hooks.example.test/")).toBe("PHOEBE_NOTICE_URL is not an https URL");
    expect(problem("https://user@hooks.example.test/")).toMatch(/username or password/);
  });
});

test("noticeReason drops Phoebe's hidden markers and keeps the words", () => {
  expect(noticeReason("Pick the API.\n\n<!-- phoebe-blocked -->")).toBe("Pick the API.");
  expect(noticeReason("Keep `<!-- this -->`.\n<!-- phoebe-unit-timeout count=3 -->\n")).toBe(
    "Keep `<!-- this -->`.",
  );
});

describe("createNoticeSender", () => {
  const ASK: NoticeAsk = {
    event: "blocked",
    kind: "issues",
    ref: "issue:7",
    target: { objectType: "issue", id: 7 },
    commentUrl: null,
    reason: "Pick the API.",
  };

  function sender(opts: {
    transport: NoticeTransport;
    events?: readonly NoticeEvent[];
    env?: NodeJS.ProcessEnv;
    readUnit?: () => Promise<never>;
  }) {
    const lines: string[] = [];
    const notices = createNoticeSender({
      notice: { ...NOTICE_DEFAULTS, events: opts.events ?? NOTICE_EVENTS },
      env: opts.env ?? { PHOEBE_NOTICE_URL: URL_VALUE, PHOEBE_NOTICE_SECRET: "signing-value" },
      repo: "acme/widget",
      readUnit:
        opts.readUnit ??
        (async () => ({
          title: "Add the widget",
          url: "https://github.com/acme/widget/issues/7",
          author: "ada",
          assignees: [],
        })),
      now: () => NOW,
      log: (line) => lines.push(line),
      transport: { retryDelaysMs: [0, 0], ...opts.transport },
    });
    return { notices, lines };
  }

  test("a notice that fails for good logs one line: the event, the unit and the last status", async () => {
    const { fetchFn, seen } = fetchAnswering(503);
    const { notices, lines } = sender({ transport: { fetchFn } });
    notices!.send(ASK);
    await notices!.close();
    expect(seen).toHaveLength(3);
    expect(lines).toEqual([
      "Could not send the blocked notice for issues issue:7 — HTTP 503 (3 tries).",
    ]);
  });

  test("a unit GitHub cannot describe is still sent, with what is known", async () => {
    const { fetchFn, seen } = fetchAnswering(200);
    const { notices, lines } = sender({
      transport: { fetchFn },
      readUnit: () => Promise.reject(new Error("HTTP 502")),
    });
    notices!.send(ASK);
    await notices!.close();
    expect(JSON.parse(seen[0]!.text)).toMatchObject({
      unit: {
        type: "issue",
        number: 7,
        title: null,
        url: "https://github.com/acme/widget/issues/7",
        author: null,
        assignees: [],
      },
      reason: "Pick the API.",
    });
    expect(lines).toEqual([]);
  });

  test("an event the block leaves out is not sent", async () => {
    const { fetchFn, seen } = fetchAnswering(200);
    const { notices } = sender({ transport: { fetchFn }, events: ["paused"] });
    notices!.send(ASK);
    await notices!.close();
    expect(seen).toEqual([]);
  });

  test("closing drops a notice whose receiver never answers", async () => {
    const { notices, lines } = sender({
      transport: {
        closeGraceMs: 5,
        fetchFn: (_url, init) =>
          new Promise((_resolve, reject) =>
            init!.signal!.addEventListener("abort", () => reject(new Error("aborted"))),
          ),
      },
    });
    notices!.send(ASK);
    await notices!.close();
    expect(lines).toEqual([
      "Could not send the blocked notice for issues issue:7 — the engine stopped (1 try).",
    ]);
  });

  test("a URL nothing can be sent to makes no sender, and is logged once without its value", () => {
    const { fetchFn, seen } = fetchAnswering(200);
    const { notices, lines } = sender({
      transport: { fetchFn },
      env: { PHOEBE_NOTICE_URL: "http://hooks.example.test/url-path-token" },
    });
    expect(notices).toBeNull();
    expect(seen).toEqual([]);
    expect(lines).toEqual([
      "The config has a `notice` block but PHOEBE_NOTICE_URL is not an https URL, so no notice is sent.",
    ]);
  });
});
