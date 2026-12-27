import type { SessionRow } from "phoebe-agent/contracts";
import { age } from "./facts.ts";
import { coarseDuration } from "./reachability.ts";
import { NEEDS_OPERATE, TAMPERED_BANNER } from "./remote-routes.ts";

export function DevicesPanel({
  rows,
  self,
  canOperate,
  tampered,
  counts,
  now,
  note,
  trouble,
  blocked = false,
  onRevoke,
  onSignOut,
  onRead,
}: {
  rows: SessionRow[] | null;
  self: string | null;
  canOperate: boolean;
  tampered: boolean;
  counts: { active: number; expired: number } | null;
  now: Date;
  note: string;
  trouble?: string | null;
  blocked?: boolean;
  onRevoke?: (sessionId: string) => void;
  onSignOut?: () => void;
  onRead?: () => void;
}) {
  return (
    <section className="devices" aria-label="Devices">
      <h2>
        Devices
        {counts === null ? null : (
          <span className="muted devices-count">
            {" "}
            {counts.active} active{counts.expired > 0 ? `, ${counts.expired} expired` : ""}
          </span>
        )}
      </h2>
      {tampered ? (
        <p className="refusal" role="alert">
          {TAMPERED_BANNER}
        </p>
      ) : null}
      {blocked ? (
        <p className="muted">Not readable while blocked.</p>
      ) : rows === null ? (
        onRead === undefined ? (
          <p className="muted">Reading the devices…</p>
        ) : (
          <p className="verbs">
            <button type="button" onClick={onRead}>
              Read the devices list
            </button>
          </p>
        )
      ) : rows.length === 0 ? (
        <p className="muted">No devices paired.</p>
      ) : (
        <table className="rows devices-table">
          <thead>
            <tr>
              <th>Label</th>
              <th>Device</th>
              <th>Paired as</th>
              <th>Scopes</th>
              <th>Last seen</th>
              <th>Expires</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const expired = Date.parse(row.expiresAt) <= now.getTime();
              const mine = self !== null && row.id === self;
              return (
                <tr key={row.id} className={expired ? "expired" : undefined}>
                  <td>
                    {row.label}
                    {mine ? <span className="chip src">this device</span> : null}
                  </td>
                  <td>{[row.deviceType, row.os].filter((part) => part !== "").join(" · ")}</td>
                  <td>{row.pairedAs === null ? <span className="muted">—</span> : row.pairedAs}</td>
                  <td>
                    {row.scopes.map((scope) => (
                      <span key={scope} className="chip">
                        {scope}
                      </span>
                    ))}
                  </td>
                  <td className="muted">{age(row.lastSeenAt, now)} ago</td>
                  <td className={expired ? "bad" : undefined}>
                    {expired
                      ? `expired ${age(row.expiresAt, now)} ago`
                      : `in ${coarseDuration(Date.parse(row.expiresAt) - now.getTime())}`}
                  </td>
                  <td>
                    {mine ? (
                      <button type="button" className="quiet" onClick={onSignOut}>
                        sign out
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="quiet"
                        disabled={!canOperate || onRevoke === undefined}
                        title={canOperate ? undefined : NEEDS_OPERATE}
                        onClick={() => onRevoke?.(row.id)}
                      >
                        revoke
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {rows !== null && onRead !== undefined ? (
        <p className="verbs">
          <button type="button" className="quiet" onClick={onRead}>
            Read again
          </button>
        </p>
      ) : null}
      {trouble === null || trouble === undefined ? null : <p className="refusal">{trouble}</p>}
      <p className="muted">{note}</p>
    </section>
  );
}
