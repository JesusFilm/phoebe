import { parseMarker } from "../kinds/dependencies/fingerprint.ts";
import { readIssueCandidates, type FiledCandidate } from "../kinds/dependencies/issue-body.ts";
import { asBranchRef, asPrNumber, type BranchRef, type PrNumber } from "./branded.ts";
import type { PhoebeConfig } from "./config-schema.ts";
import type { PreReviewResult, RiskGrade, RiskGradeResult } from "./contracts/unit-record.ts";
import { parseFeatureIssueNumber } from "./feature-branch.ts";
import type { GitHubClient } from "./github-client.ts";
import { addUnitLabelCreatingIfMissing, RISK_LABELS } from "./labels.ts";
import { parseIssueNumberFromBranch } from "./orchestrator.ts";
import { branchHeadOnOrigin, type OriginHub } from "./origin-hub.ts";
import { preReviewResultOf } from "./pre-review.ts";
import { gradeRisk, riskLine, riskLineOf, withRiskLine, type RiskRules } from "./risk-grade.ts";
import { envNames, readNumber, settingAt } from "./settings-catalogue.ts";
import type { WorkKindGitHub } from "./work-kinds/definition.ts";

/** What a unit knows of a pull request's inputs that the pull request itself may not show. */
export type KnownInputs = {
  /** The issue body the unit was picked with, read before its agent ran. */
  issueBody?: string;
  /** The text that carries the dependency marker, when it is not the pull request's body. */
  trailer?: string;
  preReview?: PreReviewResult;
};

/** One unit's hold on risk grading. Nothing here throws over a grade: a failure is logged. */
export type UnitRisk = {
  /**
   * Grade a pushed branch, open its pull request through `create`, and label
   * it. `create` gets the line for the body, or nothing when there is no grade,
   * and returns the new number, or `null` to have it looked up by branch.
   */
  openPr(
    opts: KnownInputs & { branch: BranchRef; base: string },
    create: (line?: string) => PrNumber | null,
  ): void;
  /**
   * Grade an open pull request again after a push to it, and put its label and
   * line to the new answer. Passes over an integration pull request and one
   * Phoebe did not open.
   */
  regrade(pr: PrNumber | { branch: BranchRef }, known?: KnownInputs): void;
  /** `client` with every pull request it opens graded, and the line kept when it rewrites a body. */
  gradingClient(client: WorkKindGitHub): WorkKindGitHub;
  /** The highest grade the unit gave, or `null` when it graded nothing. */
  result(): RiskGradeResult | null;
};

type Graded = { result: RiskGradeResult; line: string };

const GRADES: readonly RiskGrade[] = ["low", "medium", "high"];

function rulesOf(config: PhoebeConfig, env: NodeJS.ProcessEnv): RiskRules | null {
  if (config.risk === undefined) return null;
  const names = envNames(settingAt("risk.lowMaxLines"));
  const lowMaxLines = readNumber(env, names, { integer: true, min: 1 });
  return { ...config.risk, ...(lowMaxLines !== undefined ? { lowMaxLines } : {}) };
}

/** Risk grading for one engine, or `null` when the tenant has no `risk` block. */
export function createRiskGrader(opts: {
  config: PhoebeConfig;
  env: NodeJS.ProcessEnv;
  github: GitHubClient;
}): { forUnit(unit: { hub: OriginHub; log: (line: string) => void }): UnitRisk } | null {
  const { config, env, github } = opts;
  const rules = rulesOf(config, env);
  if (rules === null) return null;

  function candidatesOf(
    branch: BranchRef,
    markerText: string,
    issueBody: string | undefined,
  ): FiledCandidate[] | undefined {
    const marker = parseMarker(markerText);
    const issueNumber = parseIssueNumberFromBranch(branch);
    if (marker === null || issueNumber === null) return undefined;
    const body = issueBody ?? github.issueBody(issueNumber);
    const listed = parseMarker(body);
    if (listed === null) return undefined;
    const sameBundle = listed.key === marker.key && listed.fingerprint === marker.fingerprint;
    return sameBundle ? readIssueCandidates(body) : [];
  }

  return {
    forUnit({ hub, log }) {
      const results = new Map<number, RiskGradeResult>();

      const attempt = <T>(what: string, run: () => T): T | null => {
        try {
          return run();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          log(`Could not ${what}: ${message.trim()}`);
          return null;
        }
      };

      const grade = (branch: BranchRef, base: string, body: string, known: KnownInputs): Graded => {
        attempt("fetch before grading, so grading the refs from before it", () => hub.fetch());
        const commit = branchHeadOnOrigin(hub, branch);
        if (commit === null) throw new Error(`origin has no ${branch}`);
        const candidates = candidatesOf(branch, known.trailer ?? body, known.issueBody);
        const preReview = known.preReview ?? preReviewResultOf(body);
        const result = gradeRisk({
          files: hub.touchedFiles(`origin/${base}`, commit),
          rules,
          ...(candidates !== undefined ? { candidates } : {}),
          ...(preReview !== null ? { preReview } : {}),
        });
        return { result, line: riskLine(result, commit) };
      };

      const show = (pr: PrNumber, { result }: Graded, labels: readonly string[]): void => {
        results.set(pr, result);
        log(`Graded PR #${pr} ${result.grade} risk. ${result.rule}.`);
        attempt(`label PR #${pr} with its risk grade`, () => {
          const target = { objectType: "pr", id: pr } as const;
          const wanted = RISK_LABELS[result.grade];
          for (const { name } of Object.values(RISK_LABELS)) {
            if (name !== wanted.name && labels.includes(name)) github.removeUnitLabel(target, name);
          }
          if (!labels.includes(wanted.name)) {
            addUnitLabelCreatingIfMissing(github, target, wanted, log);
          }
        });
      };

      const openPrOn = (branch: BranchRef): PrNumber | null => {
        const open = github
          .branchPrs([branch])
          .get(branch)
          ?.find((pr) => pr.closedAt === null);
        return open === undefined ? null : asPrNumber(Number(open.number));
      };

      const openPr: UnitRisk["openPr"] = ({ branch, base, ...known }, create) => {
        const graded =
          parseFeatureIssueNumber(branch) !== null
            ? null
            : attempt(`grade ${branch}'s risk`, () => grade(branch, base, "", known));
        const created = create(graded?.line);
        if (graded === null) return;
        attempt(`find ${branch}'s pull request to label`, () => {
          const pr = created ?? openPrOn(branch);
          if (pr !== null) show(pr, graded, []);
        });
      };

      return {
        openPr,

        regrade(target, known = {}) {
          attempt("grade the risk of a pull request after a push", () => {
            if (typeof target === "object" && parseFeatureIssueNumber(target.branch) !== null) {
              return;
            }
            const pr = typeof target === "object" ? openPrOn(target.branch) : target;
            if (pr === null) return;
            const { headRefName, baseRefName, body, labels } = github.prGradeFacts(pr);
            const openedByPhoebe =
              headRefName.startsWith(config.branchPrefix) || riskLineOf(body) !== null;
            if (!openedByPhoebe || parseFeatureIssueNumber(headRefName) !== null) return;
            const graded = grade(headRefName, baseRefName, body, known);
            show(pr, graded, labels);
            attempt(`write the risk line on PR #${pr}`, () =>
              github.updatePrBody(pr, withRiskLine(body, graded.line, known.trailer)),
            );
          });
        },

        gradingClient(client) {
          const opening = (
            pr: { head: string; base: string; body: string },
            create: (body: string) => PrNumber | null,
          ): void =>
            openPr({ branch: asBranchRef(pr.head), base: pr.base, trailer: pr.body }, (line) =>
              create(line === undefined ? pr.body : withRiskLine(pr.body, line)),
            );
          const graded: Pick<WorkKindGitHub, "createPr" | "createPullRequest" | "updatePrBody"> = {
            createPr: (pr) =>
              opening(pr, (body) => {
                client.createPr({ ...pr, body });
                return null;
              }),
            createPullRequest: (pr) => {
              let created: PrNumber;
              opening(pr, (body) => (created = client.createPullRequest({ ...pr, body })));
              return created!;
            },
            updatePrBody: (pr, body) => {
              const line = riskLineOf(client.prBody(pr));
              client.updatePrBody(pr, line === null ? body : withRiskLine(body, line));
            },
          };
          return new Proxy(client, {
            get: (target, prop, receiver) =>
              Reflect.get(Object.hasOwn(graded, prop) ? graded : target, prop, receiver),
          });
        },

        result() {
          const highest = [...results.values()].sort(
            (a, b) => GRADES.indexOf(b.grade) - GRADES.indexOf(a.grade),
          );
          return highest[0] ?? null;
        },
      };
    },
  };
}
