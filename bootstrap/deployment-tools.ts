import type { RemoteScope } from "../src/contracts/remote-protocol.ts";
import { UNIT_RECORD_OUTCOMES, type RawHistoryQuery } from "../src/history.ts";
import { textResult, type McpToolListing, type McpToolSurface } from "../src/mcp/protocol.ts";
import { checkToolArguments, type JsonSchema } from "../src/mcp/unit-tool.ts";

/** What an API route answers: the status, and the body it sends as JSON. */
export type ApiAnswer = { status: number; body: object };

/** The API routes the deployment tools share, bound to the session that asks. */
export type DeploymentToolRoutes = {
  report: () => ApiAnswer;
  history: (query: RawHistoryQuery) => ApiAnswer;
  paused: () => ApiAnswer;
  pausedAnswer: (questionId: string, body: unknown) => Promise<ApiAnswer>;
  pausedCancel: (questionId: string, body: unknown) => Promise<ApiAnswer>;
  wake: (body: unknown) => ApiAnswer;
  observe: (body: unknown) => ApiAnswer;
};

/** The most unit records one `query_history` call returns. */
export const HISTORY_TOOL_MAX_RECORDS = 50;

type DeploymentTool = McpToolListing & {
  needs: RemoteScope;
  call: (
    routes: DeploymentToolRoutes,
    args: Record<string, unknown>,
  ) => ApiAnswer | Promise<ApiAnswer>;
};

function objectOf(
  properties: Record<string, JsonSchema>,
  required: readonly string[] = [],
): McpToolListing["inputSchema"] {
  return { type: "object", properties, required, additionalProperties: false };
}

const QUESTION_ID: JsonSchema = {
  type: "string",
  description: "The question's `questionId` from `list_paused`.",
};

const DEPLOYMENT_TOOLS: readonly DeploymentTool[] = [
  {
    name: "get_report",
    description:
      "Read the deployment report: every tenant and pipeline, what each is working on now, " +
      "holds, spend and the last doctor run. `builtAt` says when the report was written.",
    needs: "read",
    inputSchema: objectOf({}),
    call: (routes) => routes.report(),
  },
  {
    name: "query_history",
    description:
      "Read finished units, newest first, with totals over every unit the filters match. " +
      `Returns at most ${HISTORY_TOOL_MAX_RECORDS} records. When \`nextBefore\` is not null, ` +
      "call again with the same filters and `before` set to it for the next page.",
    needs: "read",
    inputSchema: objectOf({
      cell: {
        type: "string",
        description: "One pipeline of one tenant, by its cell `id` in the report.",
      },
      kind: { type: "string", description: "A work kind, like `issues` or `reviews`." },
      outcome: { type: "string", enum: UNIT_RECORD_OUTCOMES },
      provider: { type: "string", description: "The agent provider the unit ran on." },
      model: { type: "string", description: "The model the unit ran on." },
      since: {
        type: "string",
        description: "A date or ISO timestamp: units that started at or after it.",
      },
      before: {
        type: "string",
        description: "The previous page's `nextBefore`, or an ISO timestamp.",
      },
      limit: {
        type: "integer",
        description: `Records to return, from 1 to ${HISTORY_TOOL_MAX_RECORDS}.`,
      },
    }),
    call: (routes, { limit, ...filters }) =>
      routes.history({
        ...(filters as RawHistoryQuery),
        limit: String(
          Math.min((limit as number | undefined) ?? Infinity, HISTORY_TOOL_MAX_RECORDS),
        ),
      }),
  },
  {
    name: "list_paused",
    description:
      "List every unit waiting for a person's answer, oldest question first: the question, its " +
      "context and choices, the issue or pull request, and when it lapses.",
    needs: "read",
    inputSchema: objectOf({}),
    call: (routes) => routes.paused(),
  },
  {
    name: "answer_paused",
    description:
      "Answer the question a paused unit is waiting on, which resumes the unit. The question is " +
      "for the person you are working with, not for you. Put it to them, with its context and " +
      "choices, and wait for their reply. The answer must be theirs: send what they said, and " +
      "never an answer you chose or guessed. `conflict` means someone answered first.",
    needs: "operate",
    inputSchema: objectOf(
      {
        questionId: QUESTION_ID,
        text: { type: "string", description: "The person's answer, in their words." },
      },
      ["questionId", "text"],
    ),
    call: (routes, { questionId, ...body }) => routes.pausedAnswer(questionId as string, body),
  },
  {
    name: "cancel_paused",
    description:
      "Withdraw the question a paused unit is waiting on and drop the unit's paused work. The " +
      "work cannot be brought back, so do it only when the person asks for it.",
    needs: "operate",
    inputSchema: objectOf({ questionId: QUESTION_ID }, ["questionId"]),
    call: (routes, { questionId, ...body }) => routes.pausedCancel(questionId as string, body),
  },
  {
    name: "wake",
    description:
      "Start the next pass of the matching pipelines now instead of at their next poll. With no " +
      "arguments it wakes every pipeline of every tenant.",
    needs: "operate",
    inputSchema: objectOf({
      tenant: { type: "string", description: "One tenant, as `owner/repo`." },
      pipeline: { type: "string", description: "One pipeline, by name." },
    }),
    call: (routes, args) => routes.wake(args),
  },
  {
    name: "observe",
    description:
      "Start an observer run now. It is refused when one is already running for the tenant.",
    needs: "operate",
    inputSchema: objectOf({
      tenant: {
        type: "string",
        description:
          "The tenant, as `owner/repo`. Needed when more than one tenant declares the observer.",
      },
      lookback: {
        type: "string",
        description: "How far back this run reads, like `14d` or `36h`.",
      },
    }),
    call: (routes, args) => routes.observe(args),
  },
];

/**
 * The deployment tools a session with `scopes` is served. Each call returns
 * the body its API route sends. The result is an error only where the route
 * turned the request itself away, so a `conflict` or a `refused` outcome is
 * read as an answer.
 */
export function deploymentToolSurface(
  routes: DeploymentToolRoutes,
  scopes: readonly RemoteScope[],
): McpToolSurface {
  return {
    tools: DEPLOYMENT_TOOLS.filter((tool) => scopes.includes(tool.needs)),
    async callTool(name, args) {
      const tool = DEPLOYMENT_TOOLS.find((candidate) => candidate.name === name);
      if (tool === undefined) return null;
      if (!scopes.includes(tool.needs)) {
        return textResult(`${name} refused: this session does not have \`${tool.needs}\`.`, true);
      }
      const problems = checkToolArguments(args, tool.inputSchema);
      if (problems.length > 0) {
        return textResult(`Invalid arguments: ${problems.join("; ")}.`, true);
      }
      const { body } = await tool.call(routes, args);
      return textResult(JSON.stringify(body), "error" in body);
    },
  };
}
