import type { PhoebeConfig } from "../config-schema.ts";
import type { AnyWorkKindDefinition } from "./definition.ts";
import { issueProducerKind } from "./issue-producer.ts";

export function researchKind(config: PhoebeConfig): AnyWorkKindDefinition {
  return issueProducerKind({
    name: "research",
    promptFile: config.promptFiles.research,
    noun: `${config.researchLabel} ticket(s)`,
    unitNoun: "research ticket",
    verb: "Researching",
    unitLabel: config.researchLabel,
    listIssues: (ctx) => ctx.github.listResearchIssues(),
  });
}
