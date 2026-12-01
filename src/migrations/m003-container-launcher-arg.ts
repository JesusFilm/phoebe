import { ConfigRefusal } from "../config-handle.ts";
import type { Migration } from "../migrate.ts";

const DOCKERFILE_REL_PATH = "container/Dockerfile";

const PINNED_VERSION_RE = /\bphoebe-agent@(\d+\.\d+\.\d+)\b/;

const SIMPLE_RUN_RE =
  /^(RUN[ \t]+npm[ \t]+install[ \t]+-g[ \t]+)phoebe-agent@(\d+\.\d+\.\d+)[ \t]*$/m;

type DetectData = { content: string; version: string };

export const containerLauncherArgMigration: Migration = {
  id: "container-launcher-arg",
  title: "Lift PHOEBE_AGENT_VERSION to an ARG",
  appliesTo: ["solo-root", "workspace-root"] as const,

  detect(_dir, readFile) {
    const content = readFile(DOCKERFILE_REL_PATH);
    if (content === null) return null;
    if (/^ARG[ \t]+PHOEBE_AGENT_VERSION\b/m.test(content)) return null;
    const match = PINNED_VERSION_RE.exec(content);
    if (match === null) return null;
    return { content, version: match[1] } satisfies DetectData;
  },

  describe(data) {
    const { version } = data as DetectData;
    return `add ARG PHOEBE_AGENT_VERSION=${version} and reference it in the RUN line`;
  },

  apply(_dir, data, _readFile) {
    const { content, version } = data as DetectData;

    const m = SIMPLE_RUN_RE.exec(content);
    if (m === null) {
      return new ConfigRefusal(
        `In container/Dockerfile, replace the pinned phoebe-agent@${version} install with:\n\n` +
          `  ARG PHOEBE_AGENT_VERSION=${version}\n` +
          `  RUN npm install -g phoebe-agent@\${PHOEBE_AGENT_VERSION}`,
      );
    }

    const runLine = m[0]!;
    const prefix = m[1]!;
    const newContent = content.replace(
      runLine,
      `ARG PHOEBE_AGENT_VERSION=${version}\n${prefix}phoebe-agent@\${PHOEBE_AGENT_VERSION}`,
    );
    return { [DOCKERFILE_REL_PATH]: newContent };
  },
};

export default containerLauncherArgMigration;
