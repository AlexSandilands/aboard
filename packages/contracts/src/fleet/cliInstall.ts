import { BRAND } from "../brand.ts";
import {
  CLI_INSTALL_DIR,
  CLI_LAUNCHER_NAME,
  DOWNLOAD_LINES,
  LINK_COMMAND_LINES,
  SERVER_LAUNCHER_NAME,
  platformLines,
  serverReleaseBaseUrl,
  shellWord,
} from "./runnerInstall.ts";

// The command line on a computer without a runner (docs/features/cli.md#getting-it). One with a runner has it already:
// the server's releases carry it, and the runner's updates bring its new versions.

export const CLI_INSTALL_SCRIPT = "install-cli.sh";

/** The command line as one file, for a computer with Node and no tarball of its own: Windows, say. */
export const CLI_FILE = `${CLI_LAUNCHER_NAME}-cli.mjs`;

/** The line that installs the command line, or updates it. */
export function cliInstallCommand(version: string, baseUrl?: string | null): string {
  const base = baseUrl || serverReleaseBaseUrl(version) || "<release URL>";
  const args = baseUrl ? ` -s -- --base-url ${shellWord(baseUrl)}` : "";
  return `curl -fsSL ${shellWord(`${base}/${CLI_INSTALL_SCRIPT}`)} | sh${args}`;
}

/**
 * `install-cli.sh` for `version`: puts `~/.local/bin/<id>` on this computer, with a Node of its own beside it. Where a
 * runner is installed it points at the command line that came with that, and downloads nothing. POSIX sh, and safe to
 * pipe into `sh`, as the runner's script is. Running it again updates it.
 */
export function cliInstallScript(version: string): string {
  const name = CLI_LAUNCHER_NAME;
  return `#!/bin/sh
# Installs ${BRAND.name}'s command line, \`${name}\`, for this user; it then signs in with \`${name} login <address>\`.
#   --version <v>     the release to install (default ${version})
#   --base-url <url>  where the release files are, instead of GitHub
set -eu

version="${version}"
base_url=""
while [ $# -gt 0 ]; do
  case "$1" in
    --version) version="$2"; shift 2 ;;
    --base-url) base_url="$2"; shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
[ -n "$base_url" ] || base_url="${serverReleaseBaseUrl("$version") ?? ""}"

fail() {
  echo "$1" >&2
  exit 1
}

data="\${XDG_DATA_HOME:-$HOME/.local/share}"
bin="$HOME/.local/bin"
${LINK_COMMAND_LINES}
taken="$bin/${name} is another program, so it was left alone. Move it away, then run this again."

done_with() {
  echo "$1"
  case ":$PATH:" in
    *":$bin:"*) ;;
    *) echo "Add $bin to your PATH to run it as \\\`${name}\\\`." ;;
  esac
  echo "Sign in with: ${name} login <your ${BRAND.name} address>"
}

runner="$data/${SERVER_LAUNCHER_NAME}/current/bin/${name}"
if [ -x "$runner" ]; then
  mkdir -p "$bin"
  link_command "$runner" || fail "$taken"
  done_with "The command line came with the runner on this computer, and is updated with it."
  exit 0
fi

${platformLines("command line")}
name="${CLI_INSTALL_DIR}-$version-$platform"
root="$data/${CLI_INSTALL_DIR}"
mkdir -p "$root/releases" "$bin"
if [ -x "$root/releases/$name/bin/${name}" ]; then
  echo "Version $version is already downloaded."
else
${DOWNLOAD_LINES}fi
# Run once before anything points at it.
"$root/releases/$name/bin/${name}" --version >/dev/null </dev/null || fail "The download doesn't run on this computer; nothing was changed."
link_command "$root/current/bin/${name}" || fail "$taken"
ln -sfn "releases/$name" "$root/current"
for old in "$root/releases"/*; do
  [ "$old" = "$root/releases/$name" ] || rm -rf "$old"
done
done_with "${BRAND.name}'s command line $version is installed."
`;
}
