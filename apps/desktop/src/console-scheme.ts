import path from "node:path";

/** The scheme the renderer is served on. */
export const CONSOLE_SCHEME = "phoebe";

/**
 * The host under it. A host rather than a bare path so the scheme has room for
 * the sign-in deep link `phoebe://auth?code=…` (#554) without either one having
 * to move.
 */
export const CONSOLE_HOST = "console";

/** The URL the window loads. The console routes on the hash, so this is its only entry. */
export const CONSOLE_URL = `${CONSOLE_SCHEME}://${CONSOLE_HOST}/index.html`;

/**
 * The file one request on the console scheme is asking for, or null when it is
 * asking for something the bundle does not hold.
 *
 * Null, not a throw: the handler answers 404 either way, and a malformed URL is
 * a page asking for something rather than the app being broken.
 */
export function consoleFileFor(url: string, bundleDir: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== `${CONSOLE_SCHEME}:` || parsed.host !== CONSOLE_HOST) return null;

  let pathname: string;
  try {
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }

  const root = path.resolve(bundleDir);
  const file = path.resolve(root, `.${pathname === "/" ? "/index.html" : pathname}`);

  return file === root || file.startsWith(root + path.sep) ? file : null;
}
