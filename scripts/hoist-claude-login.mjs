#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
function flag(name) {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  return args[i + 1] ?? "";
}
const has = (name) => args.includes(name);

if (has("--help") || has("-h")) {
  console.log(
    readFileSync(new URL(import.meta.url))
      .toString()
      .split("\n")
      .filter((l) => l.startsWith("//"))
      .map((l) => l.slice(3))
      .join("\n"),
  );
  process.exit(0);
}

const envFile = resolve(flag("--envfile") ?? ".phoebe/.env");
const VAR = "CLAUDE_CODE_OAUTH_TOKEN";

function readLine(prompt) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((res) =>
    rl.question(prompt, (a) => {
      rl.close();
      res(a.trim());
    }),
  );
}

async function resolveToken() {
  const fromArg = flag("--token");
  if (fromArg) return fromArg.trim();
  if (process.env[VAR]) return process.env[VAR].trim();

  if (!has("--no-launch")) {
    console.error("Launching `claude setup-token` — complete the browser sign-in with your");
    console.error("Claude Pro/Max account, then copy the token it prints.\n");
    const r = spawnSync("claude", ["setup-token"], { stdio: "inherit" });
    if (r.error?.code === "ENOENT") {
      console.error(
        "\n`claude` is not on PATH. Install the CLI (npm i -g @anthropic-ai/claude-code)",
      );
      console.error("or run `claude setup-token` elsewhere and re-run with --token <token>.");
      process.exit(127);
    }
  }
  const pasted = await readLine("\nPaste the token here: ");
  if (!pasted) {
    console.error("No token entered.");
    process.exit(2);
  }
  return pasted;
}

function upsert(file, key, value) {
  mkdirSync(dirname(file), { recursive: true });
  const exists = existsSync(file);
  if (exists) {
    try {
      chmodSync(file, 0o600);
    } catch {}
  }
  const line = `${key}=${value}`;
  let body = exists ? readFileSync(file, "utf8") : "";
  body = body.replace(new RegExp(`^${key}=.*(?:\\r?\\n|$)`, "gm"), "");
  if (body && !body.endsWith("\n")) body += "\n";
  body += line + "\n";
  writeFileSync(file, body, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {}
}

const token = (await resolveToken()).trim();
if (!token) {
  console.error("No token supplied.");
  process.exit(2);
}
if (/[\r\n]/.test(token)) {
  console.error("Token must not contain line breaks.");
  process.exit(2);
}
if (!token.startsWith("sk-ant-")) {
  console.error(
    `Warning: token does not look like an OAuth token (expected sk-ant-…). Writing it anyway.`,
  );
}
upsert(envFile, VAR, token);

console.error(`\n✓ Wrote ${VAR} to ${envFile} (mode 0600).`);
console.error(`\nTwo more steps to run Claude under the subscription:`);
console.error(`  1. Point Phoebe's claude provider at the token instead of the API key.`);
console.error(`     In phoebe.config.ts:  providerEnv: { claude: "${VAR}" }`);
console.error(`  2. Make sure the Claude CLI is installed in your image (Dockerfile):`);
console.error(`     RUN npm install -g @anthropic-ai/claude-code@<version>`);
console.error(`  Then rebuild + restart the container. See docs/claude-subscription-auth.md.`);
