import type { AlertBody, AlertCondition } from "phoebe-agent/contracts";

/** Which arm an alert came in on, and therefore which page a click opens. */
export type AlertSubject =
  | { arm: "remote"; deploymentId: string }
  | { arm: "local"; install: string };

/** The tag one route's alert folds on. */
export function alertTag(input: {
  arm: AlertSubject["arm"];
  id: string;
  pipeline: string | null;
  tenant?: string | undefined;
  condition: string;
}): string {
  const about = input.pipeline ?? input.tenant;
  const subject = about === undefined ? "" : `/${about}`;
  return `${input.arm}/${input.id}${subject}:${input.condition}`;
}

/** One banner, ready for whatever is going to show it. */
export type Notifiable = {
  /** What the OS folds on (#524 §5). */
  tag: string;
  title: string;
  body: string;
  /** Where a click goes, or null for the test alert, which is about no one. */
  subject: AlertSubject | null;
  /** Set on a per-pipeline condition: the tab a click should land on. */
  pipeline: string | null;
  /** The alert's condition; absent on a banner that is not an alert. */
  condition?: AlertCondition;
  /** The alert's `since`, which on `needs-input` is when the newest question was asked. */
  since?: string;
};

/**
 * What to show for one alert, or null when nothing should be. Pure, so the two
 * suppressions are a thing a test can state rather than a thing a browser has
 * to be put in the right mood to demonstrate.
 */
export function notificationFor(input: {
  alert: AlertBody;
  arm: AlertSubject["arm"];
  enabled: boolean;
  focused: boolean;
}): Notifiable | null {
  if (!input.enabled || input.focused) return null;
  const { alert } = input;
  if (alert.kind === "test") {
    return { tag: "test", title: "Phoebe", body: alert.text, subject: null, pipeline: null };
  }
  const name = alert.deployment.name;
  const id = alert.deployment.keyFingerprint;
  const pipeline = alert.pipeline ?? null;
  return {
    tag: alertTag({
      arm: input.arm,
      id,
      pipeline,
      tenant: alert.tenant,
      condition: alert.condition,
    }),
    title: name,
    body: withoutPrefix(alert.text, `${name}: `),
    subject:
      input.arm === "remote" ? { arm: "remote", deploymentId: id } : { arm: "local", install: id },
    pipeline,
    condition: alert.condition,
    since: alert.since,
  };
}

/**
 * As much of the web `Notification` API as this module touches. Structural
 * rather than the DOM's own type so a test needs no browser — and `onclick`
 * takes the event the DOM would pass, because the real constructor's handler
 * does and a narrower signature would not accept it.
 */
export type NotificationLike = new (
  title: string,
  init: { body: string; tag: string; silent: boolean },
) => { onclick: ((event: Event) => unknown) | null };

export type NotifierOptions = {
  /** The constructor, injected so a test needs no OS and no permission. */
  Notification: NotificationLike;
  /** Bring the window forward and open the subject's page (#524 §6). */
  open: (notifiable: Notifiable) => void;
};

export type Notifier = {
  /** Show one alert, if it should be shown. Returns what was shown, or null. */
  show: (input: {
    alert: AlertBody;
    arm: AlertSubject["arm"];
    enabled: boolean;
    focused: boolean;
  }) => Notifiable | null;
  /**
   * Show a banner that is already made, with the same two suppressions. For
   * what is not an alert and so has no edge rule behind it: updates on offer.
   */
  raise: (notifiable: Notifiable, manner: { enabled: boolean; focused: boolean }) => boolean;
};

/**
 * The raise path. One `new Notification` per edge, tagged so the OS folds it
 * onto whatever it is replacing, and silent — every time, not only for a clear.
 */
export function createNotifier(options: NotifierOptions): Notifier {
  const banner = (notifiable: Notifiable): void => {
    const notification = new options.Notification(notifiable.title, {
      body: notifiable.body,
      tag: notifiable.tag,
      silent: true,
    });
    notification.onclick = () => options.open(notifiable);
  };
  return {
    show(input) {
      const notifiable = notificationFor(input);
      if (notifiable === null) return null;
      banner(notifiable);
      return notifiable;
    },
    raise(notifiable, manner) {
      if (!manner.enabled || manner.focused) return false;
      banner(notifiable);
      return true;
    },
  };
}

function withoutPrefix(text: string, prefix: string): string {
  return text.startsWith(prefix) ? text.slice(prefix.length) : text;
}
