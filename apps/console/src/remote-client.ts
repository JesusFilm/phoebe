import { REMOTE_ROUTES } from "phoebe-agent/contracts";
import type {
  ConfigEditValue,
  DesktopBridge,
  DoctorRunResponse,
  EditReceipt,
  FleetVerbResponse,
  HistoryPage,
  HistoryQuery,
  ObserveResponse,
  PausedVerbResponse,
  RemoteResponse,
  SessionRow,
} from "phoebe-agent/contracts";
import { historyPath, type HistoryFetch } from "./history.ts";
import type { ObserveFetch, ObserveRunner } from "./observer.ts";
import { tooOldToAnswer, type PausedSource } from "./paused.ts";
import { NEEDS_OPERATE } from "./remote-routes.ts";

/** What `/api/secrets` answered. */
export type RemoteSecretReceipt = {
  outcome: "written" | "refused";
  tenant: string;
  key: string;
  editId?: string;
  detail: string;
};

/** A request the deployment turned down, with its status and what it said. */
export class RemoteRequestError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, body: unknown) {
    super(messageFor(status, body));
    this.name = "RemoteRequestError";
    this.status = status;
    this.body = body;
  }
}

function messageFor(status: number, body: unknown): string {
  if (status === 403) return NEEDS_OPERATE;
  if (status === 401) return "the session no longer works here — pair again";
  const error = (body as { error?: unknown } | null)?.error;
  return typeof error === "string" ? `${status} ${error}` : `the deployment answered ${status}`;
}

export type RemoteClient = {
  /** Set one field of the root config. The receipt is the deployment's own; a refusal is still an answer. */
  configSet: (edit: {
    path: string;
    value: ConfigEditValue;
    fingerprint: string;
  }) => Promise<EditReceipt>;
  /** Ask the deployment to run doctor. What it finds arrives as the next report. */
  doctorRun: () => Promise<DoctorRunResponse>;
  /** Set or clear one tenant secret. The value goes in the body and nowhere else. */
  secretSet: (input: {
    tenant: string;
    key: string;
    value: string | null;
  }) => Promise<RemoteSecretReceipt>;
  /** Every session the deployment holds, and which is this one. */
  sessions: () => Promise<{ sessions: SessionRow[]; self: string }>;
  /** Drain every pipeline and hold the fleet down. The container and the API stay up. */
  fleetStop: () => Promise<FleetVerbResponse>;
  /** Release the hold. */
  fleetStart: () => Promise<FleetVerbResponse>;
  /**
   * One page of unit history (#931). A 404 is a deployment from before the
   * route, which has no history to give: "too old", not an error.
   */
  history: (query: HistoryQuery) => Promise<HistoryFetch>;
  /**
   * Start an observer run (#938). A refusal is an answer; a 404 is a
   * deployment from before the route (#937): "too old", not an error.
   */
  observe: ObserveRunner;
  /**
   * The units waiting for an answer (#1143), and answering or cancelling one.
   * A 404 with no outcome in its body is a deployment from before the routes:
   * "too old", not an error. A 409 or any other outcome the routes answer
   * with is an answer.
   */
  paused: PausedSource;
};

export function createRemoteClient(bridge: DesktopBridge, deploymentId: string): RemoteClient {
  const send = async (
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<RemoteResponse> => {
    const response = await bridge.remotes.request(deploymentId, {
      method,
      path,
      ...(body === undefined ? {} : { body }),
    });
    if (response.status >= 400) throw new RemoteRequestError(response.status, response.body);
    return response;
  };

  return {
    async configSet(edit) {
      const response = await send("POST", REMOTE_ROUTES.configSet, {
        id: editId(),
        path: edit.path,
        value: edit.value,
        fingerprint: edit.fingerprint,
      });
      return (response.body as { receipt: EditReceipt }).receipt;
    },
    async doctorRun() {
      const response = await send("POST", REMOTE_ROUTES.doctorRun, {});
      return response.body as DoctorRunResponse;
    },
    async secretSet(input) {
      const response = await send("POST", REMOTE_ROUTES.secrets, input);
      return response.body as RemoteSecretReceipt;
    },
    async sessions() {
      const response = await send("GET", REMOTE_ROUTES.sessions);
      return response.body as { sessions: SessionRow[]; self: string };
    },
    async fleetStop() {
      const response = await send("POST", REMOTE_ROUTES.fleetStop, {});
      return response.body as FleetVerbResponse;
    },
    async fleetStart() {
      const response = await send("POST", REMOTE_ROUTES.fleetStart, {});
      return response.body as FleetVerbResponse;
    },
    async history(query) {
      try {
        const response = await send("GET", historyPath(query));
        if (!isHistoryPage(response.body)) {
          throw new Error("the deployment answered with something that is not a history page");
        }
        return { kind: "page", page: response.body };
      } catch (error) {
        if (error instanceof RemoteRequestError && error.status === 404) return { kind: "too-old" };
        throw error;
      }
    },
    paused: {
      async list() {
        try {
          const response = await send("GET", REMOTE_ROUTES.paused);
          const rows = (response.body as { paused?: unknown } | null)?.paused;
          if (!Array.isArray(rows)) {
            throw new Error("the deployment answered with something that is not a paused list");
          }
          return { kind: "list", rows };
        } catch (error) {
          if (error instanceof RemoteRequestError && error.status === 404) {
            return { kind: "too-old" };
          }
          throw error;
        }
      },
      answer: (questionId, text) =>
        pausedVerb(questionId, () =>
          send("POST", pausedPath(REMOTE_ROUTES.pausedAnswer, questionId), { text }),
        ),
      cancel: (questionId) =>
        pausedVerb(questionId, () =>
          send("POST", pausedPath(REMOTE_ROUTES.pausedCancel, questionId), {}),
        ),
    },
    async observe(request): Promise<ObserveFetch> {
      try {
        const response = await send("POST", REMOTE_ROUTES.observe, request);
        return { kind: "answer", answer: response.body as ObserveResponse };
      } catch (error) {
        if (error instanceof RemoteRequestError && error.status === 404) return { kind: "too-old" };
        throw error;
      }
    },
  };
}

async function pausedVerb(
  questionId: string,
  ask: () => Promise<RemoteResponse>,
): Promise<PausedVerbResponse> {
  try {
    const response = await ask();
    if (!isVerbResponse(response.body)) {
      throw new Error("the deployment answered with something that is not a paused-unit answer");
    }
    return response.body;
  } catch (error) {
    if (!(error instanceof RemoteRequestError)) throw error;
    if (isVerbResponse(error.body)) return error.body;
    if (error.status === 404) return tooOldToAnswer(questionId);
    throw error;
  }
}

function pausedPath(route: string, questionId: string): string {
  return route.replace(":id", encodeURIComponent(questionId));
}

function isVerbResponse(body: unknown): body is PausedVerbResponse {
  return (
    isObject(body) &&
    typeof body["outcome"] === "string" &&
    typeof body["questionId"] === "string" &&
    typeof body["detail"] === "string"
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHistoryPage(body: unknown): body is HistoryPage {
  if (!isObject(body)) return false;
  const { records, summary, retained, nextBefore } = body;
  return (
    Array.isArray(records) &&
    records.every(
      (record) =>
        isObject(record) &&
        typeof record["cell"] === "string" &&
        isObject(record["unit"]) &&
        typeof record["unit"]["kind"] === "string",
    ) &&
    isObject(summary) &&
    typeof summary["units"] === "number" &&
    isObject(summary["byOutcome"]) &&
    isObject(summary["costUsd"]) &&
    isObject(summary["tokens"]) &&
    isObject(retained) &&
    (nextBefore === null || typeof nextBefore === "string")
  );
}

function editId(): string {
  return `edit_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** The one line a thrown request reads as. */
export function requestTrouble(error: unknown): string {
  if (error instanceof RemoteRequestError) return error.message;
  return error instanceof Error ? error.message : String(error);
}
