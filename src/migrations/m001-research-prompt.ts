import { readFileSync } from "node:fs";
import type { Migration } from "../migrate.ts";
import { moduleDirOf, resolvePackageResource } from "../package-resource.ts";

const PROMPT_REL_PATH = "prompts/research-prompt.md";

function shippedContent(): string {
  return readFileSync(
    resolvePackageResource(PROMPT_REL_PATH, moduleDirOf(import.meta.url)),
    "utf8",
  );
}

export const researchPromptMigration: Migration = {
  id: "add-research-prompt",
  title: "Scaffold missing research-prompt.md",
  appliesTo: ["solo-root"] as const,

  detect(_dir, readFile) {
    return readFile(PROMPT_REL_PATH) === null ? true : null;
  },

  describe() {
    return `scaffold ${PROMPT_REL_PATH} from the shipped default`;
  },

  apply() {
    return { [PROMPT_REL_PATH]: shippedContent() };
  },
};

export default researchPromptMigration;
