import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { TENANT_CONFIG_FILE, TENANT_ENV_FILE } from "../bootstrap/tenants.ts";
import { DEFAULT_PROMPT_FILE_BY_KIND, PROVIDER_NAMES, type ProviderName } from "./config-schema.ts";
import type {
  InitOutcome,
  InitProfile,
  InitReport,
  InitScaffoldOutcome,
  InitTenantOutcome,
} from "./contracts/init-report.ts";
import { defaultGit, type GitRunner } from "./git-model.ts";
import { moduleDirOf, resolvePackageResource } from "./package-resource.ts";
import {
  DEFAULT_INIT_PROVIDERS,
  defaultProviderFor,
  keepProviderBlocks,
  providerBlocksIn,
} from "./provider-install.ts";
import {
  defaultRepoUrl,
  parseSlug,
  renderTenantConfig,
  slugFromRemoteUrl,
  TENANT_ENV_EXAMPLE,
  TENANT_PLACEHOLDER_SLUG,
  TENANT_PLACEHOLDER_URL,
} from "./tenant-commands.ts";
import { stripUrlCredentials } from "./git-auth.ts";

export type { InitOutcome, InitProfile, InitReport, InitScaffoldOutcome, InitTenantOutcome };

/** Placeholder tokens rendered into every scaffolded file. */
export type TemplateParams = {
  /** The consumer's install command (also written into the config). */
  installCommand: string;
  /** The npm package name of the CLI — normally `phoebe-agent`. */
  cliBin: string;
  /** The npm version a scaffolded image pins that CLI to. */
  cliVersion: string;
};

export const DEFAULT_TEMPLATE_PARAMS: TemplateParams = {
  installCommand: "npm ci",
  cliBin: "phoebe-agent",
  get cliVersion() {
    return thisPackageVersion();
  },
};

function thisPackageVersion(): string {
  const raw = readFileSync(join(moduleDirOf(import.meta.url), "..", "package.json"), "utf8");
  const { version } = JSON.parse(raw) as { version?: unknown };
  if (typeof version !== "string") {
    throw new Error("phoebe-agent's package.json carries no version to pin a scaffolded image to.");
  }
  return version;
}

/**
 * The scaffolded config's crash-reporting line (#474), exactly as both config
 * templates carry it. Not a `{{TOKEN}}`: the templates stay parseable TypeScript
 * (the vendored parser's own test reads one), so the consent answer is written
 * by swapping this line rather than rendering a placeholder.
 */
export const REPORTING_TEMPLATE_LINE = "reporting: { maintainers: false },";

/**
 * The solo config template's provider line (#869). Swapped, like the consent
 * line, for the provider the scaffolded image installs when that is not
 * claude.
 */
export const DEFAULT_PROVIDER_TEMPLATE_LINE = 'defaultProvider: "claude",';

/**
 * One consumer-owned output produced by init. Sources are one of:
 *  - `template`: a file under the shipped `templates/` tree, rendered with
 *    placeholder substitution.
 *  - `shipped-prompt`: a file under the shipped `prompts/` tree, copied
 *    verbatim (prompts already carry their own `{{…}}` markers that the
 *    engine expands at run time — do NOT substitute those here).
 *  - `gitignore`: an additive-merge marker; `entries` are appended to any
 *    existing `.gitignore`, deduped line-wise.
 */
export type PlannedOutput = {
  destRelPath: string;
  source:
    | { kind: "template"; templateRelPath: string }
    | { kind: "shipped-prompt"; promptRelPath: string }
    | { kind: "gitignore"; entries: readonly string[] };
};

/** The Compose file that `phoebe start` generates, as `.gitignore` names it. */
export const TENANTS_COMPOSE_IGNORED = "container/compose.tenants.yml";

const SOLO_GITIGNORE_ENTRIES = [".env", "node_modules/", TENANTS_COMPOSE_IGNORED] as const;

const WORKSPACE_GITIGNORE_ENTRIES = [".env", "node_modules/", TENANTS_COMPOSE_IGNORED] as const;

const TENANT_GITIGNORE_ENTRIES = [".env"] as const;

function planContainerOutputs(): PlannedOutput[] {
  return [
    {
      destRelPath: "container/Dockerfile",
      source: { kind: "template", templateRelPath: "container/Dockerfile" },
    },
    {
      destRelPath: "container/compose.yml",
      source: { kind: "template", templateRelPath: "container/compose.yml" },
    },
    {
      destRelPath: "container/compose.local.yml",
      source: { kind: "template", templateRelPath: "container/compose.local.yml" },
    },
    {
      destRelPath: "container/compose.tailscale-sidecar.yml",
      source: { kind: "template", templateRelPath: "container/compose.tailscale-sidecar.yml" },
    },
    {
      destRelPath: "container/compose.tailscale-host.yml",
      source: { kind: "template", templateRelPath: "container/compose.tailscale-host.yml" },
    },
    {
      destRelPath: "container/tailscale/serve.json",
      source: { kind: "template", templateRelPath: "container/tailscale/serve.json" },
    },
  ];
}

/**
 * Enumerate every file init will produce for a profile. Solo prompts are
 * derived from the built-in kinds' own default prompt paths so adding a work
 * kind to the engine automatically gets its prompt scaffolded — and so a
 * consumer scaffolded today has no `promptFiles` block to migrate (#419).
 *
 * Tenant profile (`init --tenant`) is handled by {@link initTenant} — origin
 * prefill makes the config dynamic, so it is not part of this static plan.
 */
export function planInitOutputs(profile: InitProfile = "solo"): PlannedOutput[] {
  if (profile === "tenant") {
    throw new Error(
      "`phoebe init --tenant` uses initTenant() (dynamic origin prefill), not planInitOutputs.",
    );
  }

  if (profile === "workspace") {
    return [
      {
        destRelPath: "phoebe.config.ts",
        source: { kind: "template", templateRelPath: "phoebe.config.workspace.ts" },
      },
      {
        destRelPath: ".env.example",
        source: { kind: "template", templateRelPath: ".env.example" },
      },
      ...planContainerOutputs(),
      {
        destRelPath: "container/README.md",
        source: { kind: "template", templateRelPath: "container/README.md" },
      },
      {
        destRelPath: ".gitignore",
        source: { kind: "gitignore", entries: WORKSPACE_GITIGNORE_ENTRIES },
      },
    ];
  }

  const promptOutputs: PlannedOutput[] = Object.values(DEFAULT_PROMPT_FILE_BY_KIND).map(
    (relPath) => ({
      destRelPath: relPath,
      source: { kind: "shipped-prompt", promptRelPath: relPath },
    }),
  );
  return [
    {
      destRelPath: "phoebe.config.ts",
      source: { kind: "template", templateRelPath: "phoebe.config.ts" },
    },
    {
      destRelPath: ".env.example",
      source: { kind: "template", templateRelPath: ".env.example" },
    },
    ...planContainerOutputs(),
    ...promptOutputs,
    {
      destRelPath: ".gitignore",
      source: { kind: "gitignore", entries: SOLO_GITIGNORE_ENTRIES },
    },
  ];
}

/**
 * Substitute `{{KEY}}` tokens with the matching value. Unknown tokens throw
 * so a typo in a template surfaces during tests rather than silently landing
 * in a consumer's repo. Iteration is over the params (not a regex over the
 * source) so a value that happens to contain a `{{…}}`-shaped substring is
 * never re-scanned.
 */
export function renderTemplate(source: string, params: TemplateParams): string {
  let rendered = source;
  for (const [key, value] of Object.entries(params) as Array<[keyof TemplateParams, string]>) {
    const token = `{{${keyToToken(key)}}}`;
    rendered = rendered.split(token).join(value);
  }
  const leftover = /\{\{([A-Z_]+)\}\}/.exec(rendered);
  if (leftover) {
    throw new Error(
      `Template contained an unrenderable placeholder \`{{${leftover[1]}}}\` — ` +
        `every {{TOKEN}} in a scaffolded file must map to a TemplateParams field.`,
    );
  }
  return rendered;
}

function keyToToken(key: keyof TemplateParams): string {
  return key.replace(/([A-Z])/g, "_$1").toUpperCase();
}

/**
 * Additive `.gitignore` merge — append any missing entries under a `# Phoebe`
 * header, leaving existing lines untouched. An empty file becomes a bare list
 * (no header) because there's nothing else to distinguish it from.
 */
export function mergeGitignore(existing: string, entries: readonly string[]): string {
  const existingLines = new Set(
    existing
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#")),
  );
  const missing = entries.filter((entry) => !existingLines.has(entry));
  if (missing.length === 0) {
    return existing;
  }
  if (existing.trim().length === 0) {
    return `${missing.join("\n")}\n`;
  }
  const separator = existing.endsWith("\n") ? "" : "\n";
  return `${existing}${separator}\n# Phoebe\n${missing.join("\n")}\n`;
}

/** The seams `runInit` reaches the world through — all injectable (#552). */
export type InitDeps = {
  /** Root for shipped `templates/` and `prompts/`. Defaults to the walk-up from this module. */
  packageRoot?: string;
  /** Git runner for the tenant profile's origin prefill. */
  git?: GitRunner;
  /** Override the prompt seeder. Defaults to {@link copyShippedPromptsInto}. */
  seedPrompt?: (promptsDir: string) => string[];
};

export type RunInitOptions = {
  /** Directory the scaffolded files land under. Created if missing. */
  targetDir: string;
  /** Scaffold profile (solo | workspace | tenant). Default: solo. */
  profile?: InitProfile;
  /** Override template params (`installCommand`, `cliBin`). */
  params?: Partial<TemplateParams>;
  /**
   * The answer to the one consent question `phoebe init` asks on a TTY (#474):
   * whether Phoebe's own crash reports go to the maintainers. Written into the
   * scaffolded config's `reporting` block; absent or false leaves the template's
   * `maintainers: false`.
   */
  reportingMaintainers?: boolean;
  /**
   * The agent CLIs the scaffolded image installs (#869): the answer to init's
   * second TTY question, or `--providers`. Default {@link DEFAULT_INIT_PROVIDERS}.
   * The Dockerfile gets a block for each and none for the rest, and a solo
   * config names claude when it is among them, else the first.
   */
  providers?: readonly ProviderName[];
  /** Tenant profile only: the origin-prefill overrides and the prompt opt-in. */
  tenant?: Pick<InitTenantOptions, "repoSlug" | "repoUrl" | "withPrompts" | "defaultProvider">;
  deps?: InitDeps;
};

/**
 * Read one file out of the shipped package — a `templates/…` or `prompts/…`
 * path. Exported for the relay's own scaffolder (`relay/init.ts`), which reads
 * `templates/relay/…` from wherever this package was installed.
 */
export function readShippedFile(
  relPath: string,
  packageRoot: string | undefined,
  moduleDir: string,
): string {
  const absolute = packageRoot
    ? resolvePath(packageRoot, relPath)
    : resolvePackageResource(relPath, moduleDir);
  return readFileSync(absolute, "utf8");
}

/**
 * The init verb: execute the plan for the chosen profile, create missing files,
 * additively update `.gitignore`, and leave every existing file alone. Returns
 * the outcome so a caller — the CLI printer, a companion's install tab — can
 * render a summary without re-walking the filesystem. Prints nothing itself
 * (#552).
 *
 * Not idempotent in the "produces the same output twice" sense — running init
 * twice on a directory the consumer has edited must not change their files.
 * That's the entire guarded-re-run contract. A second run into an empty
 * directory *does* reproduce the first-run output.
 *
 * The tenant profile is a different scaffold, not a different set of files, so
 * it is delegated to {@link initTenant} rather than planned: origin prefill
 * makes the config dynamic. One verb still covers all three profiles, because a
 * second caller should not have to know which arm it is asking for.
 */
export function runInit(opts: RunInitOptions & { profile: "tenant" }): InitTenantOutcome;
export function runInit(opts: RunInitOptions): InitScaffoldOutcome;
export function runInit(opts: RunInitOptions): InitOutcome {
  const targetDir = resolvePath(opts.targetDir);
  const profile = opts.profile ?? "solo";
  if (profile === "tenant") {
    const { tenantDir, repoSlug, repoUrl, ...report } = initTenant({
      targetDir: opts.targetDir,
      ...(opts.tenant?.repoSlug !== undefined ? { repoSlug: opts.tenant.repoSlug } : {}),
      ...(opts.tenant?.repoUrl !== undefined ? { repoUrl: opts.tenant.repoUrl } : {}),
      withPrompts: opts.tenant?.withPrompts ?? false,
      ...(opts.tenant?.defaultProvider !== undefined
        ? { defaultProvider: opts.tenant.defaultProvider }
        : {}),
      ...(opts.deps?.seedPrompt !== undefined ? { seedPrompt: opts.deps.seedPrompt } : {}),
      ...(opts.deps?.git !== undefined ? { git: opts.deps.git } : {}),
    });
    return { ...report, profile: "tenant", targetDir: tenantDir, tenant: { repoSlug, repoUrl } };
  }
  const params: TemplateParams = {
    installCommand: opts.params?.installCommand ?? DEFAULT_TEMPLATE_PARAMS.installCommand,
    cliBin: opts.params?.cliBin ?? DEFAULT_TEMPLATE_PARAMS.cliBin,
    cliVersion: opts.params?.cliVersion ?? DEFAULT_TEMPLATE_PARAMS.cliVersion,
  };
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const providers = retainedProviders(targetDir) ?? opts.providers ?? DEFAULT_INIT_PROVIDERS;

  mkdirSync(targetDir, { recursive: true });

  const report: InitReport = { created: [], updated: [], skipped: [] };

  for (const output of planInitOutputs(profile)) {
    const destAbs = join(targetDir, output.destRelPath);
    mkdirSync(dirname(destAbs), { recursive: true });

    if (output.source.kind === "gitignore") {
      const existing = existsSync(destAbs) ? readFileSync(destAbs, "utf8") : "";
      const merged = mergeGitignore(existing, output.source.entries);
      if (merged === existing) {
        report.skipped.push(output.destRelPath);
      } else if (existing.length === 0) {
        writeFileSync(destAbs, merged);
        report.created.push(output.destRelPath);
      } else {
        writeFileSync(destAbs, merged);
        report.updated.push(output.destRelPath);
      }
      continue;
    }

    if (existsSync(destAbs)) {
      report.skipped.push(output.destRelPath);
      continue;
    }

    if (output.source.kind === "template") {
      const rawTemplate = readShippedFile(
        join("templates", output.source.templateRelPath),
        opts.deps?.packageRoot,
        moduleDir,
      );
      const rendered = renderTemplate(rawTemplate, params);
      writeFileSync(
        destAbs,
        withProviders(
          withReportingConsent(rendered, output, opts.reportingMaintainers),
          output,
          providers,
        ),
      );
    } else {
      const prompt = readShippedFile(
        output.source.promptRelPath,
        opts.deps?.packageRoot,
        moduleDir,
      );
      writeFileSync(destAbs, prompt);
    }
    report.created.push(output.destRelPath);
  }

  return { ...report, profile, targetDir };
}

function retainedProviders(targetDir: string): readonly ProviderName[] | null {
  const dockerfile = join(targetDir, "container", "Dockerfile");
  const config = join(targetDir, "phoebe.config.ts");
  if (existsSync(dockerfile)) {
    const installed = providerBlocksIn(readFileSync(dockerfile, "utf8"));
    return installed.length === 0 ? null : installed;
  }
  if (existsSync(config)) {
    const named = /^\s*defaultProvider:\s*["'](\w+)["']/m.exec(readFileSync(config, "utf8"))?.[1];
    if ((PROVIDER_NAMES as readonly string[]).includes(named ?? "")) return [named as ProviderName];
  }
  return null;
}

function withReportingConsent(
  rendered: string,
  output: PlannedOutput,
  consented: boolean | undefined,
): string {
  if (consented !== true || output.destRelPath !== "phoebe.config.ts") return rendered;
  if (!rendered.includes(REPORTING_TEMPLATE_LINE)) {
    throw new Error(
      `Template ${output.destRelPath} carries no \`${REPORTING_TEMPLATE_LINE}\` line to record consent on.`,
    );
  }
  return rendered.replace(REPORTING_TEMPLATE_LINE, "reporting: { maintainers: true },");
}

function withProviders(
  rendered: string,
  output: PlannedOutput,
  providers: readonly ProviderName[],
): string {
  if (output.source.kind !== "template") return rendered;
  if (output.source.templateRelPath === "container/Dockerfile") {
    return keepProviderBlocks(rendered, providers);
  }
  if (output.source.templateRelPath !== "phoebe.config.ts") return rendered;
  if (!rendered.includes(DEFAULT_PROVIDER_TEMPLATE_LINE)) {
    throw new Error(
      `Template ${output.destRelPath} carries no \`${DEFAULT_PROVIDER_TEMPLATE_LINE}\` line to name the provider on.`,
    );
  }
  return rendered.replace(
    DEFAULT_PROVIDER_TEMPLATE_LINE,
    `defaultProvider: ${JSON.stringify(defaultProviderFor(providers))},`,
  );
}

/**
 * Read `origin` at scaffold time (`git -C <dir> remote get-url origin`).
 * Returns null when the remotes are missing/unreadable — not a fatal error;
 * `initTenant` falls back to placeholders the operator fills.
 */
export function readOriginRemoteUrl(dir: string, git: GitRunner = defaultGit): string | null {
  try {
    const url = git(["remote", "get-url", "origin"], { cwd: dir }).trim();
    return url.length > 0 ? url : null;
  } catch {
    return null;
  }
}

export type InitTenantResult = InitReport & {
  /** Directory the in-tree install landed in. */
  tenantDir: string;
  /** Authoritative slug written into the config. */
  repoSlug: string;
  repoUrl: string;
};

export type InitTenantOptions = {
  /** Child checkout root (operator runs this after `git submodule add`). */
  targetDir: string;
  /** Explicit slug wins over origin-derived (#85 written form is authoritative). */
  repoSlug?: string;
  /** Explicit url wins over origin (and over defaultRepoUrl(slug)). */
  repoUrl?: string;
  installCommand?: string;
  checkCommand?: string;
  testCommand?: string;
  /** Opt-in seed of shipped prompts into `prompts/` (#63 pattern). */
  withPrompts?: boolean;
  /**
   * The provider the config names (#869). Default `claude`; the CLI passes one
   * the workspace root's container/Dockerfile installs.
   */
  defaultProvider?: ProviderName;
  /** Override prompt seeder (tests). Defaults to {@link copyShippedPromptsInto}. */
  seedPrompt?: (promptsDir: string) => string[];
  /** Git runner seam for origin prefill (tests). */
  git?: GitRunner;
};

/**
 * Scaffold a workspace child's in-tree Phoebe install at its repo root (#94).
 *
 * Layout (no `container/` — that is deployment-level, owned by the workspace
 * root): `phoebe.config.ts`, `.env.example`, `.gitignore` entry for `.env`.
 * Prefills `repoSlug`/`repoUrl` from the child's `origin` when present;
 * otherwise writes placeholders. Refuses if a root `phoebe.config.ts` already
 * exists (loud re-run).
 */
export function initTenant(opts: InitTenantOptions): InitTenantResult {
  const tenantDir = resolvePath(opts.targetDir);
  const configPath = join(tenantDir, TENANT_CONFIG_FILE);
  if (existsSync(configPath)) {
    throw new Error(
      `Tenant install already exists at ${configPath}. ` +
        `Edit it in place, or delete it first — refusing to overwrite.`,
    );
  }

  mkdirSync(tenantDir, { recursive: true });

  const git = opts.git ?? defaultGit;
  const originUrl = readOriginRemoteUrl(tenantDir, git);
  const originSlug = originUrl !== null ? slugFromRemoteUrl(originUrl) : null;

  let repoSlug: string;
  if (opts.repoSlug !== undefined) {
    parseSlug(opts.repoSlug);
    repoSlug = opts.repoSlug;
  } else if (opts.repoUrl !== undefined) {
    repoSlug = slugFromRemoteUrl(opts.repoUrl) ?? TENANT_PLACEHOLDER_SLUG;
  } else if (originSlug !== null) {
    repoSlug = originSlug;
  } else {
    repoSlug = TENANT_PLACEHOLDER_SLUG;
  }

  let repoUrl: string;
  if (opts.repoUrl !== undefined) {
    repoUrl = opts.repoUrl;
  } else if (opts.repoSlug !== undefined) {
    repoUrl = defaultRepoUrl(opts.repoSlug);
  } else if (originUrl !== null) {
    repoUrl = originUrl;
  } else {
    repoUrl = TENANT_PLACEHOLDER_URL;
  }
  repoUrl = stripUrlCredentials(repoUrl);

  const report: InitReport = { created: [], updated: [], skipped: [] };

  writeFileSync(
    configPath,
    renderTenantConfig({
      repoSlug,
      repoUrl,
      installCommand: opts.installCommand ?? "npm ci",
      checkCommand: opts.checkCommand ?? "npm run check",
      testCommand: opts.testCommand ?? "npm test",
      ...(opts.defaultProvider !== undefined ? { defaultProvider: opts.defaultProvider } : {}),
    }),
  );
  report.created.push(TENANT_CONFIG_FILE);

  const envExamplePath = join(tenantDir, `${TENANT_ENV_FILE}.example`);
  writeFileSync(envExamplePath, TENANT_ENV_EXAMPLE);
  report.created.push(`${TENANT_ENV_FILE}.example`);

  const gitignorePath = join(tenantDir, ".gitignore");
  const existingGitignore = existsSync(gitignorePath) ? readFileSync(gitignorePath, "utf8") : "";
  const merged = mergeGitignore(existingGitignore, TENANT_GITIGNORE_ENTRIES);
  if (merged !== existingGitignore) {
    writeFileSync(gitignorePath, merged);
    report[existingGitignore.length === 0 ? "created" : "updated"].push(".gitignore");
  } else {
    report.skipped.push(".gitignore");
  }

  if (opts.withPrompts) {
    const seed = opts.seedPrompt ?? ((dir: string) => copyShippedPromptsInto(dir));
    for (const abs of seed(join(tenantDir, "prompts"))) {
      report.created.push(abs.startsWith(tenantDir) ? abs.slice(tenantDir.length + 1) : abs);
    }
  }

  return { ...report, tenantDir, repoSlug, repoUrl };
}

/**
 * Copy the shipped default prompts into a `prompts/` dir (for
 * `init --tenant --with-prompts`). Each shipped `prompts/<name>.md` lands as
 * `<promptsDir>/<name>.md`, where the engine resolves a tenant's override from
 * its cwd. Returns the written paths. Reuses the same package-resource resolver
 * as `runInit`, so an installed dep still finds the shipped prompts.
 */
export function copyShippedPromptsInto(
  promptsDir: string,
  opts: { packageRoot?: string; moduleDir?: string } = {},
): string[] {
  const moduleDir = opts.moduleDir ?? dirname(fileURLToPath(import.meta.url));
  mkdirSync(promptsDir, { recursive: true });
  const written: string[] = [];
  for (const relPath of Object.values(DEFAULT_PROMPT_FILE_BY_KIND)) {
    const content = readShippedFile(relPath, opts.packageRoot, moduleDir);
    const dest = join(promptsDir, basename(relPath));
    writeFileSync(dest, content);
    written.push(dest);
  }
  return written;
}

/**
 * Human-readable summary suitable for the CLI to stdout after init runs.
 * `command` names the scaffolder in the first line, so `phoebe relay init`
 * reports under its own name rather than `phoebe init`'s.
 */
export function formatInitReport(report: InitReport, targetDir: string, command = "init"): string {
  const lines = [`[phoebe] ${command} → ${targetDir}`];
  const emit = (label: string, paths: readonly string[]): void => {
    if (paths.length === 0) return;
    lines.push(`  ${label}:`);
    for (const path of paths) {
      lines.push(`    ${path}`);
    }
  };
  emit("created", report.created);
  emit("updated", report.updated);
  emit("skipped (already present)", report.skipped);
  if (report.skipped.length > 0) {
    lines.push("");
    lines.push("Existing files were left untouched. Delete them and re-run init to regenerate.");
  }
  return `${lines.join("\n")}\n`;
}
