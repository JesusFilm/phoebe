import { expect, test } from "vite-plus/test";
import type { CommandEnd } from "../../src/run-to-end.ts";
import type { WorkKindCommand } from "../../src/work-kinds/definition.ts";
import { unitGit } from "./unit-git.ts";

const gitEnding = (code: CommandEnd["code"]) => {
  const commands: WorkKindCommand[] = [];
  const run = async (command: WorkKindCommand): Promise<CommandEnd> => {
    commands.push(command);
    return { code, stdout: "out", stderr: "bad object\n" };
  };
  return { git: unitGit({ run }, "/checkout"), commands };
};

test("a failure is an error to `run` and a null to `ask`", async () => {
  await expect(gitEnding(128).git.run(["show"])).rejects.toThrow(
    "Command failed: git show (exit 128)\nbad object",
  );
  expect(await gitEnding(1).git.ask(["show"])).toBeNull();
  expect(await gitEnding(0).git.ask(["show"])).toBe("out");
});

test("git that was killed has given no answer", async () => {
  await expect(gitEnding(null).git.ask(["merge-base"])).rejects.toThrow("(killed)");
});

test("it runs in the checkout and downloads no LFS file", async () => {
  const { git, commands } = gitEnding(0);
  await git.run(["merge", "main"]);
  expect(commands).toMatchObject([
    { file: "git", cwd: "/checkout", env: { GIT_LFS_SKIP_SMUDGE: "1" } },
  ]);
});
