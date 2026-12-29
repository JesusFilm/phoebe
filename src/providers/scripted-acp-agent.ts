import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

/** What the scripted agent does differently from the recorded `opencode acp` 1.19.6. */
export type AcpScript = {
  /** Every message received is appended here, one JSON line each. */
  readonly log: string;
  readonly agentCapabilities?: Record<string, unknown>;
  readonly protocolVersion?: number;
  /** The auth methods offered. When given, no session opens until `authenticate` names one. */
  readonly authMethods?: readonly string[];
  /** A sign-in is already saved, so sessions open without `authenticate`. */
  readonly signedIn?: boolean;
  /** The configOptions `session/new` and a reopened session answer with. */
  readonly options?: readonly unknown[];
  /** The configOptions `session/set_config_option` answers with. */
  readonly optionsAfter?: readonly unknown[];
  /** Answers a method with this JSON-RPC error. */
  readonly errors?: Record<string, { code: number; message: string }>;
  /** Sent before a reopened session's answer. */
  readonly replay?: readonly unknown[];
  /** Requests put to the client before the turn goes on, each waiting for its answer. */
  readonly asks?: ReadonlyArray<{ method: string; params: Record<string, unknown> }>;
  /** Updates the turn sends. */
  readonly updates?: readonly unknown[];
  /** The `session/prompt` result, or what to do in place of answering. */
  readonly prompt?: Record<string, unknown> | "hang" | "exit";
  readonly stderr?: string;
  /** Stay alive after stdin closes. */
  readonly lingers?: boolean;
};

export const SESSION_ID = "ses_scripted";

function main(script: AcpScript): void {
  const waiting = new Map<unknown, () => void>();
  let signedIn = script.signedIn ?? script.authMethods === undefined;
  const send = (message: Record<string, unknown>): void => {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };
  const update = (body: unknown): void =>
    send({ method: "session/update", params: { sessionId: SESSION_ID, update: body } });
  const ask = (request: { method: string; params: Record<string, unknown> }, index: number) =>
    new Promise<void>((resolve) => {
      const id = `ask-${index}`;
      waiting.set(id, resolve);
      send({ id, ...request });
    });

  const answers: Record<string, (id: unknown) => void | Promise<void>> = {
    initialize: (id) =>
      send({
        id,
        result: {
          protocolVersion: script.protocolVersion ?? 1,
          ...(script.authMethods === undefined
            ? {}
            : { authMethods: script.authMethods.map((method) => ({ id: method, name: method })) }),
          agentCapabilities: script.agentCapabilities ?? {
            loadSession: true,
            mcpCapabilities: { http: true, sse: true },
            sessionCapabilities: { resume: {} },
          },
        },
      }),
    authenticate: (id) => {
      signedIn = true;
      send({ id, result: {} });
    },
    "session/new": (id) =>
      send({ id, result: { sessionId: SESSION_ID, configOptions: script.options ?? [] } }),
    "session/resume": (id) => send({ id, result: { configOptions: script.options ?? [] } }),
    "session/load": (id) => {
      for (const body of script.replay ?? []) update(body);
      send({ id, result: { configOptions: script.options ?? [] } });
    },
    "session/set_config_option": (id) =>
      send({ id, result: { configOptions: script.optionsAfter ?? script.options ?? [] } }),
    "session/prompt": async (id) => {
      for (const [index, request] of (script.asks ?? []).entries()) await ask(request, index);
      for (const body of script.updates ?? []) update(body);
      if (script.prompt === "exit") process.exit(3);
      if (script.prompt !== "hang")
        send({ id, result: script.prompt ?? { stopReason: "end_turn" } });
    },
  };

  if (script.stderr !== undefined) process.stderr.write(script.stderr);
  if (script.lingers) setInterval(() => {}, 1_000);
  process.on("SIGTERM", () => {
    setTimeout(() => {
      appendFileSync(script.log, `${JSON.stringify({ signal: "SIGTERM" })}\n`);
      process.exit(0);
    }, 50);
  });
  process.stdin.on("end", () => {
    appendFileSync(script.log, `${JSON.stringify({ signal: "stdin closed" })}\n`);
  });
  createInterface({ input: process.stdin }).on("line", (line) => {
    appendFileSync(script.log, `${line}\n`);
    const message = JSON.parse(line) as { id?: unknown; method?: string };
    if (message.method === undefined) return waiting.get(message.id)?.();
    const error = script.errors?.[message.method];
    if (error !== undefined) return send({ id: message.id, error });
    if (!signedIn && message.method.startsWith("session/")) {
      const refusal = { code: -32000, message: "Authentication required" };
      return send({ id: message.id, error: refusal });
    }
    void answers[message.method]?.(message.id);
  });
}

if (import.meta.main) main(JSON.parse(process.argv[2]!) as AcpScript);
