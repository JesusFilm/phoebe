import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { AGENT_PROVIDERS } from "./contracts/agent-providers.ts";
import { providerBlock } from "./provider-install.ts";

const TEMPLATE = "templates/container/Dockerfile";
const WORKFLOW = ".github/workflows/provider-images.yml";

function read(relPath: string): string {
  return readFileSync(join(import.meta.dirname, "..", relPath), "utf8");
}

function matrixCommands(workflow: string): Map<string, string> {
  const rows = workflow.matchAll(/^ *- provider: (\S+)\n +command: (\S+)$/gm);
  return new Map([...rows].map(([, provider, command]) => [provider!, command!]));
}

function commandsCheckedAbsent(workflow: string): string[] {
  return /^ *for other in (.+); do$/m.exec(workflow)?.[1]?.split(/\s+/) ?? [];
}

describe("the files that cannot import the provider table cover it", () => {
  const template = read(TEMPLATE);
  const workflow = read(WORKFLOW);

  test.each(AGENT_PROVIDERS)("$name has an install block in the template", ({ name }) => {
    expect(
      providerBlock(template, name),
      `${TEMPLATE} has no install block for ${name}`,
    ).not.toBeNull();
  });

  test.each(AGENT_PROVIDERS)("$name is in the workflow's matrix", ({ name, command }) => {
    expect(
      matrixCommands(workflow).get(name),
      `the matrix in ${WORKFLOW} has no row for ${name} with command ${command}`,
    ).toBe(command);
  });

  test.each(AGENT_PROVIDERS)(
    "$name is in the workflow's others-are-absent loop",
    ({ name, command }) => {
      expect(
        commandsCheckedAbsent(workflow),
        `the others-are-absent loop in ${WORKFLOW} lacks ${name}'s command, ${command}`,
      ).toContain(command);
    },
  );
});
