import { describe, expect, test } from "vite-plus/test";
import { whyOutOfDate, type ImageRecord } from "./image-record.ts";
import type { ContainerField } from "./tenant-container.ts";

const RECORD: ImageRecord = {
  file: ".devcontainer/devcontainer.json",
  target: null,
  files: { ".devcontainer/devcontainer.json": "a1", ".devcontainer/devcontainer-lock.json": null },
};
const CONTAINER: ContainerField = { devcontainer: "./.devcontainer/devcontainer.json" };
const ON_MAIN = { ".devcontainer/devcontainer.json": "a1" };

const why = (
  onMain: Record<string, string>,
  container: ContainerField = CONTAINER,
  record = RECORD,
): string | null =>
  whyOutOfDate(JSON.stringify(record), {
    container,
    defaultBranch: "main",
    blobAt: (path) => onMain[path] ?? null,
  });

describe("whether a tenant's image is out of date", () => {
  test("it is not while the files it was made from are the same", () => {
    expect(why(ON_MAIN)).toBeNull();
  });

  test.each([
    ["changed", { ".devcontainer/devcontainer.json": "b2" }, "devcontainer.json changed on main"],
    ["is gone", {}, "devcontainer.json changed on main"],
    [
      "was added",
      { ...ON_MAIN, ".devcontainer/devcontainer-lock.json": "c3" },
      "devcontainer-lock.json changed on main",
    ],
  ])("it is when one of them %s, and the reason says what to do", (_what, onMain, named) => {
    expect(why(onMain)).toContain(named);
    expect(why(onMain)).toContain("Run `phoebe start` on the host");
  });

  test("it is when the tenant's config names another file or stage", () => {
    expect(why(ON_MAIN, { dockerfile: "Dockerfile" })).toContain("now names Dockerfile");
    const fromStage = { file: "Dockerfile", target: "dev", files: { Dockerfile: "d4" } };
    const target = (name: string) =>
      why({ Dockerfile: "d4" }, { dockerfile: "Dockerfile", target: name }, fromStage);
    expect(target("dev")).toBeNull();
    expect(target("other")).toContain("`container.target` changed");
  });
});
