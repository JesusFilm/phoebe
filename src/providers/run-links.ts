import type { StartProcess, UnitCommand } from "../execution-backend.ts";
import { runToEnd } from "../run-to-end.ts";

const LINK_TIMEOUT_MS = 60_000;

const LINK_FOLDER = `
set -eu
target=$1
link=$2
in_place() { [ -L "$link" ] && [ "$(readlink "$link")" = "$target" ]; }
(umask 077 && mkdir -p "$target")
if in_place; then exit 0; fi
if [ -e "$link" ] && [ ! -L "$link" ]; then
  echo "$link is not a link." >&2
  exit 1
fi
mkdir -p "$(dirname "$link")"
staged="$link.$$"
rm -f "$staged"
ln -s "$target" "$staged"
mv -fT "$staged" "$link" 2>/dev/null || mv -fh "$staged" "$link" || { rm -f "$staged"; in_place; }
`;

const LINK_MISSING_FILE = `
target=$1
link=$2
if [ -e "$target" ] && [ ! -e "$link" ] && [ ! -L "$link" ]; then ln -s "$target" "$link"; fi
exit 0
`;

const LINK_HOME = `
set -eu
home=$1
into=$2
link_entries() {
  for entry in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    name=\${entry##*/}
    if [ "$name" = "$3" ]; then continue; fi
    if [ -e "$entry" ] || [ -L "$entry" ]; then ln -s "$entry" "$2/$name"; fi
  done
}
mkdir -p "$into/.cursor"
link_entries "$home" "$into" .cursor
link_entries "$home/.cursor" "$into/.cursor" mcp.json
`;

/** Where links are made: the folder to work in, and the run's environment. */
export type LinkPlace = {
  readonly start: StartProcess;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
};

async function runLinkScript(
  place: LinkPlace,
  script: string,
  from: string,
  to: string,
): Promise<void> {
  const path = place.env["PATH"];
  const command: Pick<UnitCommand, "file" | "args" | "cwd" | "env"> = {
    file: "/bin/sh",
    args: ["-c", script, "sh", from, to],
    cwd: place.cwd,
    env: path === undefined ? {} : { PATH: path },
  };
  const { code, stderr } = await runToEnd(place.start, command, { timeoutMs: LINK_TIMEOUT_MS });
  if (code !== 0) throw new Error(stderr.trim() || `linking ${to} exited with status ${code}`);
}

/**
 * Point `link` at the folder `target`, creating that folder when it is not
 * there. A link that points elsewhere is replaced, and anything else in its
 * place is an error.
 */
export async function linkFolder(place: LinkPlace, target: string, link: string): Promise<void> {
  await runLinkScript(place, LINK_FOLDER, target, link);
}

/** Point `link` at the file `target`, when there is such a file and nothing where the link goes. */
export async function linkMissingFile(
  place: LinkPlace,
  target: string,
  link: string,
): Promise<void> {
  await runLinkScript(place, LINK_MISSING_FILE, target, link);
}

/** Link everything in `home` into the folder `into`, except `.cursor/mcp.json`. */
export async function linkCursorHome(place: LinkPlace, home: string, into: string): Promise<void> {
  await runLinkScript(place, LINK_HOME, home, into);
}
