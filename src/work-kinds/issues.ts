import type { PhoebeConfig } from "../config-schema.ts";
import type { AnyWorkKindDefinition } from "./definition.ts";
import { issueProducerKind } from "./issue-producer.ts";

export function issuesKind(config: PhoebeConfig): AnyWorkKindDefinition {
  return issueProducerKind({
    name: "issues",
    promptFile: config.promptFiles.issue,
    noun: `${config.readyLabel} issue(s)`,
    unitNoun: "issue",
    verb: "Working",
    unitLabel: config.readyLabel,
    listIssues: (ctx) => ctx.github.listReadyIssues(),
  });
}
