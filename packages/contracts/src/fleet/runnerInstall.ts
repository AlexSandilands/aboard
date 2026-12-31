import { BRAND, BRAND_REPOSITORY, brandEnv } from "../brand.ts";

// The headless server's release files and the script that installs a runner from them
// (docs/features/fleet.md#installing-a-runner). Shared by the release build, which publishes the script,
// the board, which pipes it over SSH, and the runner, which downloads its own updates.

export const SERVER_PLATFORMS = ["linux-x64", "linux-arm64", "darwin-arm64"] as const;
export type ServerPlatform = (typeof SERVER_PLATFORMS)[number];

export const isServerPlatform = (value: string): value is ServerPlatform =>
  (SERVER_PLATFORMS as readonly string[]).includes(value);

/** The launcher's name, which is also the command users type: `<id>-server`. */
export const SERVER_LAUNCHER_NAME = `${BRAND.id}-server`;

/** The command line's launcher, which every release of the server has too: `<id>` (docs/features/cli.md#getting-it). */
export const CLI_LAUNCHER_NAME: string = BRAND.id;

/** The folder a tarball unpacks to, versioned so two releases can sit side by side. */
export const serverReleaseName = (version: string, platform: ServerPlatform): string =>
  `${SERVER_LAUNCHER_NAME}-${version}-${platform}`;

/** The command line's own tarball, for a computer without a runner. */
export const cliReleaseName = (version: string, platform: ServerPlatform): string =>
  `${CLI_LAUNCHER_NAME}-cli-${version}-${platform}`;

/** The folder in the user's data home that `install-cli.sh` keeps the command line in. */
export const CLI_INSTALL_DIR = `${CLI_LAUNCHER_NAME}-cli`;

/** Of the server's tarballs and the command line's. */
export const SERVER_CHECKSUMS = "SHA256SUMS-server.txt";
export const RUNNER_INSTALL_SCRIPT = "install-runner.sh";

/** Where a version's release files are downloaded from; null when the product isn't published on GitHub. */
export function serverReleaseBaseUrl(version: string): string | null {
  if (!BRAND_REPOSITORY) return null;
  return `https://github.com/${BRAND_REPOSITORY.owner}/${BRAND_REPOSITORY.repo}/releases/download/v${version}`;
}

/** The release platform of a machine, from Node's `process.platform` and `process.arch`; null when there is none. */
export function serverPlatformOf(platform: string, arch: string): ServerPlatform | null {
  const name = `${platform}-${arch}`;
  return isServerPlatform(name) ? name : null;
}

/** One word to a POSIX shell, whatever it holds; a plain one stays as it is, so the usual command reads cleanly. */
export const shellWord = (value: string): string =>
  /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

/** A board's address, as the machine reaches it, and a join code from its Add machine window. */
export interface JoinTarget {
  url: string;
  code: string;
}

/**
 * The one-line command that installs a runner on a machine. With `join` it joins that board too, or only joins where a
 * runner is there already; without, the machine joins afterwards with `connect` (`runnerConnectCommand`).
 */
export function runnerInstallCommand(
  version: string,
  options: {
    /** The release files somewhere other than GitHub. */
    baseUrl?: string | null;
    /** Set for the script, whose service keeps the variables it is installed with and goes back to the defaults of the rest. */
    env?: Record<string, string>;
    join?: JoinTarget;
  } = {},
): string {
  const { baseUrl, join } = options;
  const base = baseUrl || serverReleaseBaseUrl(version) || "<release URL>";
  const args = [
    // The script must be told too, or it would download the tarball from GitHub.
    ...(baseUrl ? ["--base-url", shellWord(baseUrl)] : []),
    ...(join ? ["--join", shellWord(join.url), shellWord(join.code)] : []),
  ];
  const script = shellWord(`${base}/${RUNNER_INSTALL_SCRIPT}`);
  const env = Object.entries(options.env ?? {}).map(([name, value]) => `${name}=${shellWord(value)} `);
  return `curl -fsSL ${script} | ${env.join("")}sh${args.length > 0 ? ` -s -- ${args.join(" ")}` : ""}`;
}

/** The command that joins a machine to a board where the runner is installed already. */
export const runnerConnectCommand = ({ url, code }: JoinTarget): string =>
  `${SERVER_LAUNCHER_NAME} connect ${shellWord(url)} ${shellWord(code)}`;

/**
 * The launcher's command `install-runner.sh --join` leaves the decisions to (apps/server/src/osService/joinHere.ts):
 * `--check <url>` says whether this computer may join, changing nothing, and `<url> <code>` joins it. With
 * `JOIN_ONLY_FLAG` first it never installs: the release that runs it is deleted afterwards.
 */
export const JOIN_HERE_COMMAND = "join-here";
export const JOIN_ONLY_FLAG = "--only";
/** The script's `--port`: apart from the shell's variable, which gives way to the port an installed service has. */
export const JOIN_PORT_FLAG = "--port";

/** What its `--check` exits with where a runner runs that isn't the service's: that one joins, and nothing is installed. */
export const JOIN_ONLY_EXIT_CODE = 3;

/** Sets `$platform`, and stops where there is no release for this machine or nothing to fetch one with. */
export const platformLines = (what: string): string => `case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) platform=linux-x64 ;;
  Linux-aarch64 | Linux-arm64) platform=linux-arm64 ;;
  Darwin-arm64) platform=darwin-arm64 ;;
  *) fail "There is no ${BRAND.name} ${what} for $(uname -s) $(uname -m)." ;;
esac
command -v curl >/dev/null 2>&1 || fail "curl is needed to download the ${what}."
command -v tar >/dev/null 2>&1 || fail "tar is needed to unpack the ${what}."
`;

/** Downloads `$name.tar.gz` from `$base_url`, checks it against the release's checksums and unpacks it in `$root/releases`. */
export const DOWNLOAD_LINES = `  tmp="$(mktemp -d "$root/releases/.download.XXXXXX")"
  trap 'rm -rf "$tmp"' EXIT
  echo "Downloading $base_url/$name.tar.gz"
  curl -fsSL -o "$tmp/$name.tar.gz" "$base_url/$name.tar.gz" </dev/null ||
    fail "Couldn't download $base_url/$name.tar.gz. Is there a release $version for $platform?"
  curl -fsSL -o "$tmp/sums" "$base_url/${SERVER_CHECKSUMS}" </dev/null ||
    fail "Couldn't download the checksums from $base_url/${SERVER_CHECKSUMS}."
  expected="$(awk -v file="$name.tar.gz" '$2 == file { print $1 }' "$tmp/sums")"
  [ -n "$expected" ] || fail "The release's checksums don't list $name.tar.gz."
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$tmp/$name.tar.gz" | awk '{ print $1 }')"
  else
    actual="$(shasum -a 256 "$tmp/$name.tar.gz" | awk '{ print $1 }')"
  fi
  [ "$actual" = "$expected" ] || fail "The download doesn't match its checksum ($actual, not $expected); nothing was installed."
  tar -xzf "$tmp/$name.tar.gz" -C "$tmp"
  rm -rf "$root/releases/$name"
  mv "$tmp/$name" "$root/releases/$name"
  rm -rf "$tmp"
  trap - EXIT
`;

/**
 * `link_command <launcher>`: points `~/.local/bin/<id>` at the command line in a release. A program of the user's own by
 * that name stays, and it then answers 1.
 */
export const LINK_COMMAND_LINES = `link_command() {
  if [ -L "$bin/${CLI_LAUNCHER_NAME}" ]; then
    case "$(readlink "$bin/${CLI_LAUNCHER_NAME}")" in
      */${SERVER_LAUNCHER_NAME}/* | */${CLI_INSTALL_DIR}/*) ;;
      *) return 1 ;;
    esac
  elif [ -e "$bin/${CLI_LAUNCHER_NAME}" ]; then
    return 1
  fi
  ln -sfn "$1" "$bin/${CLI_LAUNCHER_NAME}"
}
`;

/**
 * `install-runner.sh` for `version`: downloads that release's tarball for the machine it runs on, checks it against
 * the release's checksums, unpacks it under `~/.local/share/<id>-server/releases/`, points `current` and
 * `~/.local/bin/<id>-server` at it, installs the background service and says how to join a board.
 *
 * With `--join` it joins the board as well, and is for a computer in any state: it downloads and checks the release, asks
 * it whether this computer may join (nothing is changed when it may not), installs what is missing and joins last, so
 * that the code is only used once everything else has worked.
 *
 * POSIX sh, and safe to pipe into `sh`: nothing in it reads stdin. Running it again installs over what is there, so
 * it is also how a runner is updated by hand.
 */
export function runnerInstallScript(version: string): string {
  const launcher = SERVER_LAUNCHER_NAME;
  return `#!/bin/sh
# Installs the ${BRAND.name} runner on this machine; it then joins a board with \`${launcher} connect\`.
#   --version <v>     the release to install (default ${version})
#   --base-url <url>  where the release files are, instead of GitHub
#   --port <n>        the port the runner listens on, on this machine only
#   --join <url> <code>  join the board at that address too, with a code from its Add machine window
set -eu

version="${version}"
base_url=""
port=""
join_url=""
join_code=""
while [ $# -gt 0 ]; do
  case "$1" in
    --version) version="$2"; shift 2 ;;
    --base-url) base_url="$2"; shift 2 ;;
    --port) port="$2"; shift 2 ;;
    --join)
      if [ $# -lt 3 ] || [ -z "$2" ] || [ -z "$3" ]; then echo "--join needs the board's address and a code." >&2; exit 2; fi
      join_url="$2"; join_code="$3"; shift 3 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
[ -n "$base_url" ] || base_url="${serverReleaseBaseUrl("$version") ?? ""}"

fail() {
  echo "$1" >&2
  exit 1
}

${platformLines("runner")}
# A command run over SSH gets a bare PATH. The service keeps the PATH it is installed with, so take the one a login
# shell has: that is where claude, codex, copilot, agy and gh are found.
login_path="$("\${SHELL:-/bin/sh}" -lic 'printf "\\n__PATH__%s\\n" "$PATH"' 2>/dev/null </dev/null | sed -n 's/^__PATH__//p' | tail -n 1)" || login_path=""
if [ -n "$login_path" ]; then PATH="$login_path"; fi
export PATH

name="${launcher}-$version-$platform"
root="\${XDG_DATA_HOME:-$HOME/.local/share}/${launcher}"
bin="$HOME/.local/bin"
mkdir -p "$root/releases"

# Migrations only go forward: a runner already here on a newer version is never moved back, by a board or by hand.
installed=""
keep=""
if [ -x "$root/current/bin/${launcher}" ]; then
  installed="$("$root/current/bin/${launcher}" --version 2>/dev/null </dev/null | head -n 1)" || installed=""
fi
if [ -n "$installed" ] && [ "$installed" != "$version" ]; then
  newer="$(awk -v a="$installed" -v b="$version" 'BEGIN {
    split(a, x, "-"); split(b, y, "-"); split(x[1], p, "."); split(y[1], q, ".")
    for (i = 1; i <= 3; i++) {
      if (p[i] + 0 > q[i] + 0) { print 1; exit }
      if (p[i] + 0 < q[i] + 0) { print 0; exit }
    }
    # The same numbers: a release is newer than its own pre-release, and rc.10 than rc.2.
    if (x[2] == "" && y[2] != "") { print 1; exit }
    split(x[2], r, "."); split(y[2], s, ".")
    if (x[2] != "" && y[2] != "" && r[1] == s[1] && r[2] + 0 > s[2] + 0) print 1; else print 0
  }')"
  if [ "$newer" = 1 ] && [ -n "$join_url" ]; then
    echo "The runner on this machine is on $installed, newer than $version, so it is kept."
    keep=1
  elif [ "$newer" = 1 ]; then
    fail "The runner on this machine is on $installed, newer than $version, and a runner is never moved back a version. Update the board instead."
  fi
fi

release="$root/releases/$name"
fresh=""
if [ -n "$keep" ]; then
  release="$root/current"
elif [ -x "$release/bin/${launcher}" ]; then
  echo "${BRAND.name} runner $version is already downloaded."
else
${DOWNLOAD_LINES}  fresh=1
fi

# Leaves no trace of a download that isn't going to be installed.
undo() {
  if [ -n "$fresh" ]; then rm -rf "$release"; fi
  rmdir "$root/releases" "$root" 2>/dev/null || true
}

if [ -n "$join_url" ]; then
  # Before anything is changed: the release says why this computer can't join, or that a runner is running here already
  # which isn't the service's (the desktop app's): that one joins, and nothing is installed beside it.
  answer=0
  "$release/bin/${launcher}" ${JOIN_HERE_COMMAND} --check "$join_url" </dev/null || answer=$?
  if [ "$answer" = ${JOIN_ONLY_EXIT_CODE} ]; then
    answer=0
    "$release/bin/${launcher}" ${JOIN_HERE_COMMAND} ${JOIN_ONLY_FLAG} "$join_url" "$join_code" </dev/null || answer=$?
    undo
    exit "$answer"
  fi
  if [ "$answer" != 0 ]; then
    undo
    fail "Nothing was installed, and the code wasn't used."
  fi
fi

# \`current\` is what the service runs through, so an update only has to point it at another release.
mkdir -p "$bin"
if [ -z "$keep" ]; then ln -sfn "releases/$name" "$root/current"; fi
ln -sfn "$root/current/bin/${launcher}" "$bin/${launcher}"
# The command line comes with the runner, and is updated with it. A release from before it has none.
${LINK_COMMAND_LINES}if [ -x "$root/current/bin/${CLI_LAUNCHER_NAME}" ]; then
  link_command "$root/current/bin/${CLI_LAUNCHER_NAME}" ||
    echo "$bin/${CLI_LAUNCHER_NAME} is something else, so the command line wasn't put there."
fi

if [ -n "$port" ]; then
  ${brandEnv("PORT")}="$port"
  export ${brandEnv("PORT")}
fi
if [ -n "$join_url" ]; then
  "$bin/${launcher}" ${JOIN_HERE_COMMAND} \${port:+${JOIN_PORT_FLAG} "$port"} "$join_url" "$join_code" </dev/null || exit 1
  exit 0
fi
"$bin/${launcher}" service install </dev/null || fail "The runner is installed in $root, but its service didn't start."

echo "The ${BRAND.name} runner is installed. To work for a board, choose Add machine there and paste the line it"
echo "shows on this machine."
`;
}
