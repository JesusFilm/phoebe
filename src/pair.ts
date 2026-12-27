import { randomBytes } from "node:crypto";
import { parseAgentSessionReceipt, type AgentSessionAsk } from "../bootstrap/agent-session-mint.ts";
import { readOrMintDeploymentId } from "../bootstrap/deployment-id.ts";
import { deploymentReportPath, readDeploymentReport } from "../bootstrap/deployment-report.ts";
import { askDrop, type DropAnswer } from "../bootstrap/file-drop.ts";
import { MINT_DROP_DIR } from "../bootstrap/mint-drop.ts";
import {
  CODE_LIFETIME_MS,
  formatCode,
  generateCode,
  hashCode,
  type PendingCode,
} from "../bootstrap/pairing-codes.ts";
import { mintAckDir } from "../bootstrap/remote-boot.ts";
import { generateToken, hashToken } from "../bootstrap/remote-sessions.ts";
import { matchLabelFlag } from "./cli-flags.ts";
import type { DeploymentField, ResolvedRemote } from "./config-schema.ts";
import type { AgentSessionOutcome, PairOutcome } from "./contracts/pair-outcome.ts";
import { REMOTE_ROUTES, type RemoteScope } from "./contracts/remote-protocol.ts";
import type { ServeOutcome } from "./contracts/start-outcome.ts";
import type { VerbIo } from "./contracts/verb-io.ts";
import {
  execJsonInContainer,
  runningDeployment,
  type ContainerExecDeps,
} from "./container-exec.ts";
import { readDeploymentCommands, readHostRemote } from "./deployment-command.ts";
import { defaultCommandRunner, runCompose, type DeploymentCompose } from "./deployment-compose.ts";
import { bootIsMainProcess, isInsideContainer } from "./execution-gate.ts";
import { MCP_SERVER_NAME } from "./mcp/protocol.ts";
import { resolveDataBase } from "./paths.ts";
import { readRemoteUrl } from "./remote-url.ts";
import { PHOEBE_SERVICE } from "./status.ts";
import { reconcileServe } from "./tailscale-serve.ts";
import { PROCESS_IO, SILENT_IO } from "./verb-io.ts";

export type { AgentSessionOutcome, PairOutcome };

/** How long the root half waits for the bootstrapper to pick the code up. */
export const MINT_ACK_WAIT_MS = 5_000;

export type ParsedPairArgs = {
  help: boolean;
  operate: boolean;
  json: boolean;
  mcp: boolean;
  label: string | null;
};

export function parsePairArgs(argv: readonly string[]): ParsedPairArgs {
  const parsed: ParsedPairArgs = {
    help: false,
    operate: false,
    json: false,
    mcp: false,
    label: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const label = matchLabelFlag(argv, i);
    if (label !== undefined) {
      parsed.label = label.value;
      i += label.consumed - 1;
    } else if (arg === "--help" || arg === "-h") parsed.help = true;
    else if (arg === "--operate") parsed.operate = true;
    else if (arg === "--json") parsed.json = true;
    else if (arg === "--mcp") parsed.mcp = true;
    else
      throw new Error(`Unknown flag \`${arg}\` for \`phoebe pair\`. See \`phoebe pair --help\`.`);
  }
  if (parsed.help) return parsed;
  if (parsed.mcp && (parsed.label === null || parsed.label.trim() === "")) {
    throw new Error(
      "`phoebe pair --mcp` needs a label. Add `--label <name>`: the devices list shows it, and " +
        "so does the comment an answer through this session leaves.",
    );
  }
  if (!parsed.mcp && parsed.label !== null) {
    throw new Error(
      "`--label` goes with `--mcp`. A companion gives its own label when it spends the code.",
    );
  }
  return parsed;
}

export const PAIR_HELP_TEXT = `phoebe pair — let the companion or an agent client reach this deployment (host-side)

Usage:
  phoebe pair              Mint a read-only code; prints the pairing link and the code
  phoebe pair --operate    Mint a code whose session may also change the deployment
  phoebe pair --mcp --label <name> [--operate]
                           Make a session for an agent client; prints the MCP
                           endpoint, the token and a server entry to paste
  phoebe pair --json       The outcome as JSON, for a program

The code is spendable once, for five minutes. A device spends it through the
companion's "add remote" (paste the link or type the code) and holds a 30-day
session afterwards; \`phoebe sessions\` lists and revokes them.

--mcp makes the 30-day session itself, with no code to spend. The token is
printed once and cannot be read back. When it expires, run the verb again.

Needs a "remote" block in phoebe.config.ts and a running container. On the host
arm, Serve is reconciled first so the link names a URL that answers. Inside the
container the verb runs as root and refuses otherwise: that is the gate that
keeps a tenant agent from minting itself a session. See docs/remote.md.
`;

/** The link a mint prints and a QR encodes. */
export function pairingLink(url: string, code: string): string {
  return `${url}/pair#code=${code}`;
}

export type PairDeps = ContainerExecDeps & {
  inContainer?: boolean;
  /** This process's uid; the in-container half refuses anything but 0. */
  uid?: number;
  bootAlive?: boolean;
  env?: NodeJS.ProcessEnv;
  random?: (n: number) => Buffer;
  now?: () => number;
  ask?: (nonce: string, content: string) => Promise<DropAnswer>;
  /** The host arm's Serve reconcile, injectable. */
  serve?: (opts: { port: number; httpsPort: number }) => Promise<ServeOutcome>;
  deploymentCommands?: DeploymentField;
  io?: Partial<VerbIo>;
};

type MintingDeployment = { dataBase: string; url: string; deploymentId: string };

function mintingDeployment(deps: PairDeps): MintingDeployment {
  const uid = deps.uid ?? process.getuid?.() ?? -1;
  if (uid !== 0) {
    throw new Error(
      "`phoebe pair` mints only as root inside the container (the gate that keeps a tenant " +
        "agent from minting itself a session). From the host, `phoebe pair` execs it that way.",
    );
  }
  if (!(deps.bootAlive ?? bootIsMainProcess())) {
    throw new Error(
      "`phoebe boot` is not this container's main process, so nothing would pick the code up.",
    );
  }
  const env = deps.env ?? process.env;
  const dataBase = resolveDataBase(env);
  const report = readDeploymentReport(deploymentReportPath(dataBase));
  const remote = report?.remote;
  if (remote === undefined || !remote.configured) {
    throw new Error(
      "this deployment has no `remote` block, so there is nothing to pair with. Add " +
        '`remote: { tailscale: "sidecar" }` or `{ tailscale: "host" }` to phoebe.config.ts, ' +
        "then `phoebe stop` and `phoebe start`.",
    );
  }
  const url = remote.url ?? (remote.arm === "host" ? readRemoteUrl(dataBase) : null);
  if (url === null) {
    throw new Error(
      remote.arm === "sidecar"
        ? "the sidecar has not joined the tailnet yet — the deployment has no URL to put in a link. " +
            "Check TS_AUTHKEY in .env and `docker compose logs tailscale`, then try again."
        : "the deployment does not know its tailnet URL yet — run `phoebe start` on the host, " +
            "which reconciles Serve and records it.",
    );
  }
  return {
    dataBase,
    url,
    deploymentId: report?.identity.deploymentId ?? readOrMintDeploymentId(dataBase),
  };
}

function scopesFor(operate: boolean): RemoteScope[] {
  return operate ? ["read", "operate"] : ["read"];
}

async function askMint(
  what: "code" | "session",
  ask: { nonce: string; content: string; dataBase: string },
  deps: PairDeps,
): Promise<string> {
  const answer = await (deps.ask === undefined
    ? askDrop(ask.nonce, ask.content, {
        dir: MINT_DROP_DIR,
        ackDir: mintAckDir(ask.dataBase),
        waitMs: MINT_ACK_WAIT_MS,
      })
    : deps.ask(ask.nonce, ask.content));
  if (answer.kind === "unanswered") {
    throw new Error(
      `the deployment did not pick the ${what} up within 5 s — is \`phoebe boot\` running with a ` +
        "`remote` block, and does /run/phoebe-mint exist in the image (`phoebe doctor` → remote)?",
    );
  }
  if (answer.kind === "refused")
    throw new Error(`the deployment refused the ${what}: ${answer.detail}`);
  return answer.detail;
}

/**
 * The in-container half, as root. Refuses as the header says, then mints.
 */
export async function runPairInContainer(
  opts: { operate: boolean },
  deps: PairDeps = { cwd: "/" },
): Promise<PairOutcome> {
  const { dataBase, url, deploymentId } = mintingDeployment(deps);
  const scopes = scopesFor(opts.operate);
  const random = deps.random ?? randomBytes;
  const now = deps.now ?? Date.now;
  const code = generateCode(random);
  const nonce = random(12).toString("base64url");
  const expiresAt = new Date(now() + CODE_LIFETIME_MS).toISOString();
  const pending: PendingCode = { nonce, hash: hashCode(code), scopes, expiresAt };
  await askMint("code", { nonce, content: JSON.stringify(pending), dataBase }, deps);
  return {
    url: pairingLink(url, formatCode(code)),
    code: formatCode(code),
    expiresAt,
    scopes,
    deploymentId,
  };
}

/**
 * The in-container half of `--mcp`, under the same gate. The token is
 * generated here and only its hash goes through the drop.
 */
export async function runPairMcpInContainer(
  opts: { operate: boolean; label: string },
  deps: PairDeps = { cwd: "/" },
): Promise<AgentSessionOutcome> {
  const { dataBase, url, deploymentId } = mintingDeployment(deps);
  const scopes = scopesFor(opts.operate);
  const random = deps.random ?? randomBytes;
  const token = generateToken(random);
  const session: AgentSessionAsk = { tokenHash: hashToken(token), label: opts.label, scopes };
  const receipt = parseAgentSessionReceipt(
    await askMint(
      "session",
      {
        nonce: random(12).toString("base64url"),
        content: JSON.stringify(session),
        dataBase,
      },
      deps,
    ),
  );
  if (receipt === null)
    throw new Error("the deployment's answer does not name the session it made");
  const endpoint = `${url}${REMOTE_ROUTES.mcp}`;
  return {
    url: endpoint,
    token,
    ...receipt,
    scopes,
    deploymentId,
    serverEntry: {
      mcpServers: {
        [MCP_SERVER_NAME]: {
          type: "http",
          url: endpoint,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    },
  };
}

/** What the host prints when the deployment drives its own runtime (#261). */
export function pairDeploymentBlockMessage(operate: boolean, mcp = false): string {
  const flags = `${mcp ? " --mcp --label <name>" : ""}${operate ? " --operate" : ""}`;
  return (
    "`phoebe pair` mints inside the container, and a config with a `deployment` block has no " +
    "Compose file to exec through. Run it in your own runtime, as root — for Docker that is " +
    `\`docker exec -u root <container> phoebe pair${flags}\`.`
  );
}

async function reachableDeployment(
  blockMessage: string,
  deps: PairDeps,
  io: VerbIo,
): Promise<DeploymentCompose> {
  if (deps.deploymentCommands !== undefined) throw new Error(blockMessage);
  const remote = deps.remote;
  if (remote === undefined) {
    throw new Error(
      "phoebe.config.ts has no `remote` block, so there is nothing to pair with. Add " +
        '`remote: { tailscale: "sidecar" }` or `{ tailscale: "host" }`, re-run `phoebe init` ' +
        "for the overlays if this install predates them, then `phoebe stop` and `phoebe start`. " +
        "See docs/remote.md.",
    );
  }
  const deployment = await runningDeployment("pair", deps);

  if (remote.arm === "host") {
    const serve =
      deps.serve ??
      ((ports: { port: number; httpsPort: number }) =>
        reconcileServe(ports, {
          run: defaultCommandRunner,
          fetchFn: fetch,
          ...(deps.env !== undefined ? { env: deps.env } : {}),
          log: io.stdout,
        }));
    const outcome: ServeOutcome = await serve({ port: remote.port, httpsPort: remote.httpsPort });
    if (outcome.state === "refused")
      throw new Error(`Serve is not serving this deployment: ${outcome.detail}`);
    await runCompose({
      deployment,
      args: ["exec", "-T", PHOEBE_SERVICE, "phoebe", "remote-url", outcome.url],
      ...(deps.runner !== undefined ? { runner: deps.runner } : {}),
      remote,
      ...(deps.env !== undefined ? { env: deps.env } : {}),
    });
    if (outcome.state === "pending") {
      io.stderr(
        `[phoebe] ${outcome.url}'s certificate is still being issued; the URL below works once it lands.`,
      );
    }
  }

  return deployment;
}

/**
 * The host half: the preconditions, Serve on the host arm, then the exec.
 * Nothing here sees the code except as the outcome it hands back.
 */
export async function runPair(opts: { operate: boolean; deps?: PairDeps }): Promise<PairOutcome> {
  const deps: PairDeps = opts.deps ?? { cwd: process.cwd() };
  const io: VerbIo = { ...SILENT_IO, ...deps.io };
  if (deps.inContainer ?? isInsideContainer()) return runPairInContainer(opts, deps);
  const deployment = await reachableDeployment(pairDeploymentBlockMessage(opts.operate), deps, io);

  io.stdout("[phoebe] code minted");
  return execJsonInContainer<PairOutcome>({
    deployment,
    args: ["pair", ...(opts.operate ? ["--operate"] : []), "--json"],
    user: "root",
    deps,
  });
}

/** The host half of `--mcp`: the preconditions {@link runPair} has, then the exec. */
export async function runPairMcp(opts: {
  operate: boolean;
  label: string;
  deps?: PairDeps;
}): Promise<AgentSessionOutcome> {
  const deps: PairDeps = opts.deps ?? { cwd: process.cwd() };
  const io: VerbIo = { ...SILENT_IO, ...deps.io };
  if (deps.inContainer ?? isInsideContainer()) return runPairMcpInContainer(opts, deps);
  const deployment = await reachableDeployment(
    pairDeploymentBlockMessage(opts.operate, true),
    deps,
    io,
  );
  return execJsonInContainer<AgentSessionOutcome>({
    deployment,
    args: [
      "pair",
      "--mcp",
      `--label=${opts.label}`,
      ...(opts.operate ? ["--operate"] : []),
      "--json",
    ],
    user: "root",
    deps,
  });
}

/** The shell lines for `--mcp`: the endpoint, the token, and the entry to paste. */
export function formatAgentSessionOutcome(outcome: AgentSessionOutcome): string {
  return [
    outcome.url,
    "",
    `  token    ${outcome.token}`,
    `  label    ${outcome.label}`,
    `  scopes   ${outcome.scopes.join(", ")}`,
    `  expires  ${outcome.expiresAt.slice(0, 10)}`,
    "",
    "The token is not shown again. Add this to your agent client's MCP servers:",
    "",
    JSON.stringify(outcome.serverEntry, null, 2),
  ].join("\n");
}

/** The shell lines: the link, the code alone, the scopes, and when it stops being spendable. */
export function formatPairOutcome(outcome: PairOutcome): string {
  const until = new Date(outcome.expiresAt);
  const hh = String(until.getHours()).padStart(2, "0");
  const mm = String(until.getMinutes()).padStart(2, "0");
  return [
    outcome.url,
    "",
    `  code    ${outcome.code}`,
    `  scopes  ${outcome.scopes.join(", ")}`,
    `  spendable for 5 minutes, until ${hh}:${mm}`,
  ].join("\n");
}

/** `phoebe pair` entry. The one place the code, or an agent session's token, reaches a terminal. */
export async function runPairCli(argv: readonly string[], deps?: PairDeps): Promise<void> {
  const parsed = parsePairArgs(argv);
  if (parsed.help) {
    process.stdout.write(PAIR_HELP_TEXT);
    return;
  }
  const inContainer = deps?.inContainer ?? isInsideContainer();
  const cwd = deps?.cwd ?? process.cwd();
  const hostDeps: PairDeps = inContainer
    ? { ...deps, cwd, inContainer }
    : {
        ...deps,
        cwd,
        inContainer,
        ...(deps?.deploymentCommands === undefined
          ? await hostDeploymentCommands(cwd)
          : { deploymentCommands: deps.deploymentCommands }),
        ...(deps?.remote === undefined ? await hostRemote(cwd) : { remote: deps.remote }),
        io: {
          ...PROCESS_IO,
          ...(parsed.mcp && parsed.json ? { stdout: PROCESS_IO.stderr } : {}),
          ...deps?.io,
        },
      };
  if (parsed.mcp && parsed.label !== null) {
    const session = await runPairMcp({
      operate: parsed.operate,
      label: parsed.label,
      deps: hostDeps,
    });
    process.stdout.write(
      parsed.json ? `${JSON.stringify(session)}\n` : `${formatAgentSessionOutcome(session)}\n`,
    );
    return;
  }
  const outcome = await runPair({ operate: parsed.operate, deps: hostDeps });
  process.stdout.write(
    parsed.json ? `${JSON.stringify(outcome)}\n` : `${formatPairOutcome(outcome)}\n`,
  );
}

async function hostDeploymentCommands(
  cwd: string,
): Promise<{ deploymentCommands?: DeploymentField }> {
  const commands = await readDeploymentCommands(cwd);
  return commands !== undefined ? { deploymentCommands: commands } : {};
}

async function hostRemote(cwd: string): Promise<{ remote?: ResolvedRemote }> {
  const remote = await readHostRemote(cwd);
  return remote !== undefined ? { remote } : {};
}
