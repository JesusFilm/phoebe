import { matchConfigFlag } from "./cli-flags.ts";
import { followConfigPointer } from "./config-pointer.ts";
import { resolveConfigPath } from "./load-config.ts";
import { noticeSecret, noticeUrlProblem, postNotice, sampleNotice } from "./notice.ts";
import { resolveDataBase } from "./paths.ts";
import { readEnvFile, resolveSecretTarget, type SecretTarget } from "./secret-command.ts";
import { tenantSecrets } from "./secret-store.ts";
import { isWorkspaceTenant } from "./tenant-commands.ts";

const NOTICE_HELP_TEXT = `phoebe notice — the notice a tenant sends when a unit needs a person

Usage:
  phoebe notice test [--tenant <owner/repo>] [--config <path>]

Sends one sample \`paused\` notice, with "test": true in its body, to the URL the
tenant's \`notice\` block names, signed the way a real one is. It makes a single
try and prints the status that came back. The exit code is non-zero when the
status is not a 2xx or the request failed. The URL is never printed.

A workspace tenant's variables come from its own .env and secret store, never from
this shell. With --config on a tenant that lives outside the workspace directory,
run this from the workspace root, or name it there with --tenant instead.

The receiver treats it as a real notice unless it reads \`test\`. One that starts
an agent for each notice starts one for this.
`;

/** What `phoebe notice` was asked to do. */
export type ParsedNoticeArgs = {
  help: boolean;
  configPath?: string;
  /** Which tenant of a workspace root, as `owner/repo`. */
  tenant?: string;
};

export function parseNoticeArgs(argv: readonly string[]): ParsedNoticeArgs {
  let help = false;
  let action: string | undefined;
  let configPath: string | undefined;
  let tenant: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--tenant" || arg.startsWith("--tenant=")) {
      const value = arg === "--tenant" ? argv[++i] : arg.slice("--tenant=".length);
      if (value === undefined || value.length === 0 || value.startsWith("-")) {
        throw new Error("`--tenant` requires an `owner/repo` argument.");
      }
      tenant = value;
      continue;
    }
    const config = matchConfigFlag(argv, i);
    if (config !== undefined) {
      configPath = config.value;
      i += config.consumed - 1;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(
        `Unknown flag \`${arg}\` for \`phoebe notice\`. See \`phoebe notice --help\`.`,
      );
    }
    if (action !== undefined || arg !== "test") {
      throw new Error(`Unknown \`phoebe notice\` command \`${arg}\`. Expected test.`);
    }
    action = arg;
  }
  if (!help && action === undefined) throw new Error("`phoebe notice` needs a command: test.");
  return {
    help,
    ...(configPath !== undefined ? { configPath } : {}),
    ...(tenant !== undefined ? { tenant } : {}),
  };
}

async function engineEnvOf(
  target: SecretTarget,
  processEnv: NodeJS.ProcessEnv,
  lookup: { cwd: string; warn: (message: string) => void },
): Promise<NodeJS.ProcessEnv> {
  const inWorkspace = target.inWorkspace || (await isWorkspaceTenant(target.configPath, lookup));
  const env: NodeJS.ProcessEnv = inWorkspace ? {} : { ...processEnv };
  for (const layer of [readEnvFile(target.envPath), tenantSecrets(target.stateDir)]) {
    for (const [key, value] of Object.entries(layer)) if (value !== "") env[key] = value;
  }
  return env;
}

/** `phoebe notice` entry. `ok` is whether the receiver answered with a `2xx`. */
export async function runNoticeCli(
  argv: readonly string[],
  deps: {
    out?: (text: string) => void;
    warn?: (message: string) => void;
    processEnv?: NodeJS.ProcessEnv;
    cwd?: string;
    fetchFn?: typeof fetch;
    now?: () => Date;
  } = {},
): Promise<{ ok: boolean }> {
  const parsed = parseNoticeArgs(argv);
  const out = deps.out ?? ((text: string) => void process.stdout.write(text));
  if (parsed.help) {
    out(NOTICE_HELP_TEXT);
    return { ok: true };
  }
  const processEnv = deps.processEnv ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const target = await resolveSecretTarget({
    configPath: await followConfigPointer(resolveConfigPath(parsed.configPath, cwd)),
    dataBase: resolveDataBase(processEnv),
    processEnv,
    ...(parsed.tenant !== undefined ? { tenant: parsed.tenant } : {}),
  });
  const { notice, slug } = target;
  if (notice === null) {
    throw new Error(`${slug}'s config has no \`notice\` block, so it sends no notice.`);
  }
  const env = await engineEnvOf(target, processEnv, {
    cwd,
    warn: deps.warn ?? ((message) => console.warn(message)),
  });
  const problem = noticeUrlProblem(notice, env);
  if (problem !== null) throw new Error(`${problem} for ${slug}, so there is nowhere to send to.`);
  const secret = noticeSecret(notice, env);
  const { ok, outcome } = await postNotice({
    url: env[notice.urlEnv]!,
    secret,
    body: sampleNotice(slug, (deps.now ?? (() => new Date()))()),
    retryDelaysMs: [],
    ...(deps.fetchFn !== undefined ? { fetchFn: deps.fetchFn } : {}),
  });
  out(
    `[phoebe] notice: sent a sample paused notice for ${slug}, ` +
      `${secret === null ? "unsigned" : `signed with ${notice.secretEnv}`}. Result: ${outcome}.\n`,
  );
  return { ok };
}
