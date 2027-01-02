# Releases

Publishing a release on GitHub builds the desktop app for Windows, macOS and Linux and the headless server for remote
machines, attaches them to the release, pushes [the cloud server's image](#the-cloud-servers-image), and updates the
board's own pacman repo for Arch Linux. Nothing is built or published from a developer's
machine. A release can first go out as an **Insiders** pre-release (`v1.5.0-rc.1`), which only installs that opted in
get, so it runs on real machines before everyone has it ([below](#insiders-pre-releases)).

## How it works

### Cutting a release

The quick way is the repo's **release skill** (`.claude/skills/release/SKILL.md`): ask an agent in this repo to draft
the next release. It finds the last release, picks the commit `main` is at and has the [full run](checks.md#the-full-run)
pass on it, suggests the version by the rules below, writes the notes in the
format [below](#release-notes) and creates a **draft** release of that commit; you read it on GitHub and publish it. It
never publishes.

By hand:

1. Pick the commit: the newest on `main` whose **full run** status is green (the mark beside it in the commit list).
   When the newest has none yet, wait for the run its merge started. If **Actions → Full run** shows none for it, or
   that run ended and left no status, as `main` had moved on, start one there with **Run workflow** and its full sha.
   Red: fix that first. Publish nothing before it is green. GitHub shows a release to everyone the moment it is
   published, so the workflow's own check can only stop what comes after.
2. On GitHub, **Releases → Draft a new release**.
3. **Choose a tag** and type the next version, `vMAJOR.MINOR.PATCH`: `v1.4.2`. As **Target**, pick that
   commit under **Recent Commits**, not `main`, which may move before you publish. Which number to raise, by the
   commits between the last release and this one (`git log --first-parent v1.4.2..<sha>`), not by what merged since:
   - **patch** (`v1.4.2` → `v1.4.3`) for fixes only;
   - **minor** (`v1.5.0`) when it adds something;
   - **major** (`v2.0.0`) when it breaks something people or agents rely on: an MCP tool or argument removed, a
     setting that has to be redone.
4. **Generate release notes**, put a `## Highlights` section above them and rename the generator's
   `## What's Changed` to `## Details` ([release notes](#release-notes)). If the generator
   offers the `pacman` release as the previous tag, pick the last version instead. **Save draft**.
5. Run `pnpm release:ready v1.4.2`. When it says that the draft can be published, **Publish release**, then
   and not later. It checks that the draft is of one commit, that its tag isn't on another one, and that the newest full
   run of that commit is green. A second run of the same commit can have ended red since you drafted.

Publishing starts `.github/workflows/release.yml`. When it finishes, the release has:

| File                                             | For                                                 |
| ------------------------------------------------ | --------------------------------------------------- |
| `Aboard-Setup-<version>.exe`                     | Windows: per-user installer, no admin rights needed |
| `Aboard-<version>-mac-arm64.dmg`                 | Macs with Apple silicon                             |
| `Aboard-<version>-mac-arm64.zip`                 | The same app, zipped                                |
| `Aboard-<version>-x86_64.AppImage`               | Any Linux distro: `chmod +x` and run                |
| `aboard_<version>_amd64.deb`                     | Debian, Ubuntu, Mint                                |
| `aboard-<version>.x86_64.rpm`                    | Fedora, openSUSE                                    |
| `aboard-<version>-linux-x64.tar.gz`              | The unpacked app; the Arch package installs this    |
| `aboard-server-<version>-<platform>.tar.gz`      | The headless server for a remote machine, with its own Node: `linux-x64`, `linux-arm64`, `darwin-arm64` ([Fleet](fleet.md)) |
| `install-runner.sh`                              | Installs the headless server of this version on a machine as a runner and starts its service; with `--join`, in the line Add machine shows, the machine joins the board too ([Fleet](fleet.md#installing-a-runner)) |
| `aboard-cli-<version>-<platform>.tar.gz`         | [The command line](cli.md#getting-it) for a computer without a runner, with its own Node, for the same platforms |
| `aboard-cli.mjs`                                 | The command line for an installed Node, as on Windows |
| `install-cli.sh`                                 | Installs the command line of this version |
| `SHA256SUMS-windows.txt`, `SHA256SUMS-macos.txt`, `SHA256SUMS-linux.txt`, `SHA256SUMS-server.txt` | Checksums of the files above |
| `Aboard-Setup-<version>.exe.blockmap`            | Lets the Windows updater fetch only changed blocks  |
| `latest.yml`, `latest-mac.yml`, `latest-linux.yml` | The update feed the installed app reads             |

and the pacman repo serves the new version, so `pacman -Syu` picks it up. The files arrive as each job finishes, and the
pacman repo is updated as soon as the Linux package is attached, without waiting for the Windows or Mac build.

### Release notes

The desktop app shows each release's body after an update ([desktop](desktop.md#release-notes)), so bodies have
two parts:

```markdown
## Highlights

### New

- **Saved views in the board header.** Save the filters you use and switch between them.

### Improved

- …

### Fixed

- …

## Details

<GitHub's generated list of pull requests>
```

The app splits the body at the `## Details` line (`splitReleaseNotes` in `packages/contracts/src/desktop.ts`): it shows
what comes before, without the `## Highlights` heading, and folds what comes after away. A body from before the
format, which starts at `## What's Changed`, splits there and shows no Highlights; one with neither heading is all
Highlights. Highlights are for people using the app: what they can now do, in plain words, with no PR numbers.

`.github/release.yml` groups the generated list by label (Features, Fixes, Other changes) and leaves out
dependency bumps. Few PRs carry those labels, so the release skill also sorts the lines by their Conventional
Commit type.

Editing a published release's notes on GitHub changes what the app shows from its next start.

### Insiders pre-releases

An Insiders pre-release is a release tagged `vMAJOR.MINOR.PATCH-rc.N` and published with **Set as a pre-release**
ticked. It builds the same files as a normal release, but reaches only:

| Install                              | Gets pre-releases when                                                                     |
| ------------------------------------ | ------------------------------------------------------------------------------------------ |
| Windows installer, AppImage          | **Get Insiders updates** is on in Settings → General → Desktop app ([desktop](desktop.md#insiders))  |
| Mac app, .deb, .rpm, tarball         | The same switch: they are told of the rc, as of any release                                |
| pacman                               | The `aboard-insiders` package is installed instead of `aboard` ([below](#the-pacman-repo)) |
| The cloud server's image             | Its own version is asked for (`:1.5.0-rc.1`). `latest` stays where it is                   |
| AUR, remote runners                  | Never by themselves: the AUR job skips pre-releases, and a runner follows its board        |

Everyone else sees nothing of it: not in the update feed (which reads GitHub's latest release, never a
pre-release), the app's release notes, the stable pacman package or the AUR.

To cut one, draft and check it as in [Cutting a release](#cutting-a-release), with two differences: the tag is the version
the normal release will have plus `-rc.N` (`v1.5.0-rc.1`, then `-rc.2` for the next try), and **Set as a
pre-release** is ticked, with **Set as the latest release** unticked. The release skill does this when asked for an
rc. Its notes are the same format; the app shows them to Insiders.

To **promote** an rc once it has run well: draft the normal release, `v1.5.0`, targeting **the commit the last rc
was built from** (`git rev-list -n 1 v1.5.0-rc.2`), not `main`, so what everyone gets is what Insiders ran. That commit
needs a green **full run** status of its own; an rc without one [can't be promoted](#the-full-run-first), so cut a new
rc. Untick **Set as a pre-release**, run the same check (`pnpm release:ready`) and publish only when it passes. Every Insiders install moves on to it by itself, since `1.5.0-rc.2 < 1.5.0`.
Keep the rc releases: Insiders installs list them in their release notes, and a board still on an rc installs its
runners from that rc's files until it updates.

The tag and the box have to agree. The workflow's first job refuses an rc tag published as a normal release (it
would become Latest and reach every install) and a plain tag marked as a pre-release (only Insiders would get it),
before anything is built. Edit the release to fix the box, then **Actions → Release → Run workflow** with its tag.

An rc runs on the user's real data, migrations included, and nothing goes back a version: turning Insiders off
leaves an install on the rc until a normal release passes it.

### Versions

A release's version is its tag without the `v`. `scripts/release-version.ts` checks the tag is three numbers
with no leading zeros, optionally followed by `-rc.N` (`N` from 1, no leading zero) for an
[Insiders pre-release](#insiders-pre-releases), and writes the version into the root `package.json` on the runner
only; the committed version stays `0.0.0`, which marks a build from source (the app checks for no updates then,
and `v0.0.0` is refused as a tag). BRAND reads it from there, so the app's health endpoint, the installer names
and the Arch package all agree.

Any other tag (`v1.2`, `v1.02.0`, `v1.2.0-beta.1`, `v1.2.0-rc.0`, `v1.2.0+1`) fails the build before anything is
packaged. `-rc.N` is the only suffix because it's the one whose pacman form is known to sort right: pacman can't
take a `-`, so `1.5.0-rc.1` is `1.5.0rc1` there (`pacmanVersion`), which vercmp puts below `1.5.0`; `1.5.0.rc1` or
`1.5.0_rc1` would sort above it and leave an Insiders install stuck on the rc. electron-builder makes the .deb and
.rpm version `1.5.0~rc.1`, which both sort below `1.5.0`, and the Windows file version `1.5.0.0`. Delete
the release and publish again with a valid tag. Release tags can't be deleted or moved while the release tags
ruleset is on ([GitHub setup](github-setup.md#the-release-tags-ruleset)), so the bad tag stays unless you switch it
off first.

The check only looks at the tag's form: it doesn't know the last release, so nothing stops a version lower than
it. The installed apps and pacman would ignore such a release, and the pacman job leaves its repo alone, but
the AUR job has no such check and would set the AUR package to it.

The first releases, `v0.1.0` to `v0.8.0`, were published with date tags (`v2026.10.21` to `v2026.11.13`) and
renamed afterwards; their files still carry the date version
([Switching from date versions](#switching-from-date-versions)).

### The full run first

The first job, `full-run`, calls [the full run](checks.md#the-full-run) for the commit the tag names. Every other job waits for it, so nothing is
built or published from a commit that isn't green, Windows included:

| The commit's `full run` status | What happens |
| ------------------------------ | ------------ |
| Green | The release goes on at once |
| None, or red | Everything runs now, on that commit. Green: the release goes on. Red: it ends there, with nothing attached, pushed or updated |
| None, and the commit is from before the full run | By hand, for its tag: refused, as nothing can check it. Published as a release: **nothing stops it**, see below |

> [!WARNING]
> Never publish a release on a commit from before the full run. GitHub runs the workflow file of the commit a release is
> of, and the one in such a commit has no `full-run` job: it builds and ships at once, with nothing checked. Every rc up
> to `v0.17.0-rc.6` is on one, so none of them can be promoted: cut a new rc from a green commit of `main` instead.
> `pnpm release:ready` refuses such a draft, as its commit has no green status.

This is the last guard, not the first: the release is on GitHub by then, with its notes, so [cut it](#cutting-a-release) from a
commit that is green already. After a red one, rerun the failed jobs if it was luck. Else turn the release back into a
draft (`gh release edit <tag> --draft`), or delete it, so that nobody is pointed to a release without files. Then fix `main` and
publish the next version: a release tag can't be moved ([the tags ruleset](github-setup.md#the-release-tags-ruleset)).
Rebuilding an older release by hand works the same way, so the files of one from before the full run can't be built
again.

### The workflow

`version` comes next, on `ubuntu-latest`: it reads whether GitHub marks the release as a pre-release and runs
`release-version.ts <tag> --prerelease <true|false>`, which refuses a tag that disagrees with it
([Insiders pre-releases](#insiders-pre-releases)). Everything else waits on it, so a mismatch builds nothing. It
passes the version and the pre-release flag on to the later jobs.

`linux`, `windows` and `mac` then build the desktop app side by side, each on that OS's GitHub runner. Each checks out
the tag, stamps the version, runs `pnpm desktop:package` (which builds the targets for the runner's OS, see
`apps/desktop/scripts/package.ts`) and uploads the results with `gh release upload --clobber`. `linux` installs `rpm`
first, for rpmbuild. `mac` runs in the `release` environment, whose secrets [sign the app](#signing-the-mac-app); the
other two never see them. The shared steps are written once, in `linux`, as YAML anchors, and each job's `env` names its
files.

A job of its own means a late or failed Mac build holds nothing else up: GitHub has kept a release waiting ten minutes
for a Mac runner. A failed one still turns the run red and leaves only the Mac files missing. **Re-run failed jobs** on
the run then builds the Mac app again and nothing else (the same goes for Windows).

Each job uploads in two steps: the installers, the Windows blockmap and the checksums first, then the update
feed (`latest.yml` on Windows, `latest-mac.yml` on macOS, `latest-linux.yml` on Linux). An installed app that reads the feed mid-upload
then finds every file it names already there; one that checks before the feed is up sees the previous version,
or a 404 on the very first release, and tries again within the hour. The checksums cover the installers only.
The AppImage carries its blockmap inside it, so Linux uploads none, nor does the Mac, whose app only tells of a new version.

electron-builder writes the feed because `package.ts` gives it a `github` publish config, with the owner and repo
read from the root `package.json` `repository`; it also writes `resources/app-update.yml` into the app, which
is where the updater looks. It never uploads anything itself (`publish: "never"`). How the app uses the feed:
[desktop](desktop.md#updates).

`server` runs beside them on `ubuntu-latest`: it stamps the version, runs `pnpm server:package`, which builds
the web app, bundles the server and builds one tarball per platform with a pinned Node runtime
([Fleet](fleet.md#the-release)), and uploads them with
`install-runner.sh` and [the command line's files](cli.md#getting-it), which the same command writes for that version. The bundle is plain JavaScript, so one Linux
runner builds the macOS tarball too.

#### The server's checksums last

`SHA256SUMS-server.txt` is the sign that a release is ready: Cortex offers one that lists it
([who reads the releases](#who-reads-the-releases)). So the `ready` job uploads it, once both `server`, which hands it
the file's text, and `image` have succeeded. When a release is built again, `server` takes the old file off before it replaces
the others. When the image fails to build, Cortex's own check doesn't offer the release and no machine can install it: **Re-run failed
jobs** builds the image and then uploads the file. Until then the install scripts stop, saying that they couldn't download the
checksums.

`ready` first compares the checksums with the files on the release, and fails when they differ. So an old run whose failed jobs
are run again after another run rebuilt the release can't give it checksums of files that are gone.

Two kinds of Cortex can run the release before the file is there: one in the desktop app, which updates from its own
[feed](#the-workflow), and one whose host takes `latest` by itself, as the image is public a moment before the file is. Their
machines can't update yet, and are [asked again](fleet.md#updates) every ten minutes until they can.

#### Signing the Mac app

There is no Apple developer account yet, so the Mac app is signed ad hoc and macOS has each user
[allow it](../guide/install.md#on-a-mac). With an account (US$99 a year), add these secrets to the `release` environment, and the
next release is signed and notarized. Nothing in the repo has to change:

| Secret                        | What it is                                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------- |
| `MAC_CERTIFICATE`             | The **Developer ID Application** certificate with its private key, a `.p12` file as base64        |
| `MAC_CERTIFICATE_PASSWORD`    | The password the `.p12` was exported with                                                         |
| `APPLE_ID`                    | The account's email address                                                                       |
| `APPLE_APP_SPECIFIC_PASSWORD` | An app-specific password for it, made at account.apple.com                                        |
| `APPLE_TEAM_ID`               | The account's team                                                                                |

`package.ts` takes an empty one as not set. A build with a certificate also encrypts the app's cookies
([desktop](desktop.md#building-and-packaging)). None of this has been tried with a real certificate. The app would still only tell of new versions: `updateMode` decides that.

#### The other jobs

Once `linux` has finished, `pacman` and `aur` update the Arch packages from the release's Linux tarball, each
skipping with a notice when its secret is missing. `aur` doesn't run for a pre-release. The release itself is unaffected either way. They download that
tarball by its full name, `aboard-<version>-linux-x64.tar.gz`: the server's tarball for the same platform ends the
same way.

To rebuild all of a release's files: **Actions → Release → Run workflow** with its tag (after one failed job,
re-running that job is enough). Uploads replace files of the same name. The pacman job won't move either package back to an older
version, and leaves the repo alone for a tag from before the Insiders package (its scripts build one package, and an
older release has nothing to add). The AUR step does nothing when the package already has that version and checksum.

### The cloud server's image

The `image` job builds [Cortex's image](cortex.md#the-image) for amd64 and arm64 and pushes it to GitHub Container Registry
as `ghcr.io/<owner>/<name>-cortex`, with the workflow's own token (`packages: write`). First it builds it for the runner's
platform and runs `.github/scripts/cortex-image-test.sh` on it, so an image that can't start or restore isn't published.

`scripts/cortex-image.ts <tag> --latest <tag of GitHub's latest release>` prints the names it gets:

| Release | Tags |
| ------- | ---- |
| `v1.4.2`, GitHub's latest release | `1.4.2`, `latest` |
| `v1.5.0-rc.1` | `1.5.0-rc.1` |
| `v1.3.0`, built again after `v1.4.2` came out | `1.3.0` |

A tag from before the image has no Dockerfile, and the job skips it with a notice.

GitHub makes a new package **private**, whatever the repo is. After the first release with an image, open the package from
the repo's page, **Package settings → Change visibility → Public**. Until then nobody else can pull it.

### The pacman repo

The repo is a GitHub release of its own, tagged `pacman` and marked as a pre-release so it's never "Latest". Its
files are what pacman fetches from a `Server`:

| File                                             | What                                                  |
| ------------------------------------------------ | ----------------------------------------------------- |
| `aboard.db`, `aboard.files`                      | The repo database, listing the newest of each package |
| `aboard-<pkgver>-1-x86_64.pkg.tar.zst`           | The package: normal releases only                     |
| `aboard-insiders-<pkgver>-1-x86_64.pkg.tar.zst`  | The Insiders package: every release, rcs included     |
| `*.sig`                                          | A detached signature for each of the above            |
| `install-arch.sh`                                | The script users run to add the repo ([below](#the-install-script)) |

`<pkgver>` is the version in pacman's form: `1.5.0`, or `1.5.0rc1` for `1.5.0-rc.1`
([Versions](#versions)). `aboard-insiders` `provides` and `conflicts` with `aboard`, so installing one offers to
remove the other, and it writes `resources/package-type` = `pacman-insiders` into the app, which is how the app
knows pacman serves it pre-releases ([desktop](desktop.md#insiders)). Between an rc and its release the two
packages differ (`aboard` 1.4.0, `aboard-insiders` 1.5.0rc2); after a normal release both are on it. pacman
compares versions only within a package, so swapping `aboard-insiders` for `aboard` in between installs the older
version on data the rc has migrated: the app and the Arch guide say to switch back only once the release is out.

The `pacman` job runs in an `archlinux:base-devel` container. It downloads what the repo serves now (a lookup
failure other than "no `pacman` release yet" stops the job, so a database can't be published without the package
it didn't rebuild), then runs `.github/scripts/pacman-repo.sh <version> <prerelease> <tarball> <current> <out>`.
For each package, it builds it if this release is for it (`aboard-insiders` always, `aboard` only for a normal
release) and newer than what the current database lists, writing the `PKGBUILD` with `scripts/arch-package.ts`,
building with makepkg from the downloaded tarball and signing it. Otherwise it carries the served package over byte
for byte, with its signature, which it checks. When nothing was built (a rebuild of an older release) it writes
nothing and the job stops there. Otherwise it signs a fresh database listing both with `repo-add --sign`, checks
every signature, and copies `packaging/install-arch.sh` in beside them.

The job then creates the `pacman` release if it doesn't exist, uploads the packages that differ from what's served
(re-uploading one that didn't change would remove it for a moment) before the database that lists them, then the
install script, and deletes every asset the out folder doesn't hold: the replaced versions' files. A file the release
should serve therefore has to be put in that folder by `pacman-repo.sh`, or the next release deletes it.

Everything is signed with a key that exists only for this repo, held in the `PACMAN_GPG_PRIVATE_KEY` secret of
the `release` environment, which only `main` and `v*` tags can deploy to
([GitHub setup](github-setup.md#ci-that-the-rules-rely-on)).
Its public half is `packaging/pacman-signing-key.asc`, fingerprint
`FB7D A6AA C8D1 5679 BE55 1C58 71CE 5664 96A2 6F6B`. With the key trusted, pacman refuses a package or database
that the key didn't sign, so the files in the release can't be swapped without the secret.

To try a change to the script before a release, run it in a container the way CI does, from the repo root and
with a tarball from `pnpm desktop:package tar.gz`:

```sh
docker run --rm -v "$PWD":/src:ro -v /tmp/repo:/out -e PACMAN_GPG_PRIVATE_KEY="$(cat private.asc)" \
  archlinux:base-devel bash -c 'pacman -Syu --noconfirm nodejs && cd /src && mkdir -p /tmp/current &&
  .github/scripts/pacman-repo.sh 0.0.0 false apps/desktop/release/aboard-0.0.0-linux-x64.tar.gz /tmp/current /out'
```

Any throwaway key works (`gpg --quick-generate-key test ed25519 sign never`).

`.github/scripts/pacman-repo-test.sh` does that through a run of releases, with stand-in tarballs and a throwaway
key, and checks what the repo serves after each: `1.4.0`, `1.5.0-rc.1`, `-rc.2`, a rebuild of `-rc.1` (no change),
`1.5.0`, a rebuild of `1.4.0` (no change). Between them it installs `aboard` from the result, switches to
`aboard-insiders`, and checks the insiders install takes `1.5.0` with `pacman -Syu`:

```sh
docker run --rm -v "$PWD":/src:ro -w /src archlinux:base-devel .github/scripts/pacman-repo-test.sh
```

### The install script

`packaging/install-arch.sh` is what the README and the [Arch Linux guide](../guide/arch-linux.md) tell Arch users to run: download it from the `pacman` release, then
`sudo bash install-arch.sh`, or `sudo bash install-arch.sh --insiders` for the Insiders package. That is the only
argument it takes, and it reads no environment variables. In order:

1. Checks it is root and that `pacman`, `pacman-key`, `pacman-conf`, `curl` and `gpg` exist.
2. Checks the repo config before changing anything, and stops if `/etc/pacman.conf` has a `[aboard]` section, if a
   file it includes defines one, or if `/etc/pacman.d/aboard.conf` exists with other content. A second section of
   the same name would be merged with ours, its `SigLevel` and servers included, so the script doesn't guess: it
   says how to switch and that the existing setup keeps working.
3. Downloads `packaging/pacman-signing-key.asc` from `main` and reads it in a throwaway keyring. Unless the file
   holds exactly one key with the fingerprint pinned in the script, it stops with nothing changed.
4. `pacman-key --init`, `--add` and `--lsign-key`.
5. Writes `/etc/pacman.d/aboard.conf` (`SigLevel = Required DatabaseRequired`) and appends
   `Include = /etc/pacman.d/aboard.conf` to `/etc/pacman.conf`, unless the line is already there.
6. `pacman -Syu --needed aboard` (or `aboard-insiders`), with pacman's prompts: switching from one package to the
   other asks to remove the installed one.

A second run finds its own file and `Include` line and changes nothing.

The script is a file users download by itself, so the repo name, the GitHub URL and the fingerprint are written
into it. `scripts/check-copies.ts` (in `pnpm check`) holds the first two to `package.json`, and the container test holds the
fingerprint to the key file. After replacing the signing key, change `key_fingerprint` in the script and the
fingerprints in `docs/guide/arch-linux.md` in the same PR, and publish a release as soon as it merges: the script fetches the key
from `main` but is itself the copy from the last release, so until then it refuses the new key and new installs
fail.

It reaches the `pacman` release only when a release is published, from that release's tag: a change to it on `main`
isn't served until the next release.

To test it, run the container test from the repo root. It runs the refusals, then installs the package the
published repo serves, runs the script a second time and, once the repo has it, switches to `aboard-insiders` with
`--insiders`:

```sh
docker run --rm -v "$PWD":/src:ro -w /src archlinux:base-devel .github/scripts/install-arch-test.sh
```

`.github/workflows/arch-install.yml` runs that, the pacman repo test and shellcheck on a PR that touches
`packaging/`, `.github/scripts/` or `scripts/arch-package.ts`, and by hand (**Actions → Arch install → Run workflow**) to check a release. It isn't a required
check: it installs from the live repo, so it can fail for reasons a PR didn't cause.

### The AUR package

The `aur` job pushes the same package, for normal releases only, as `aboard-bin` (which `provides` and `conflicts` with `aboard`) to
`ssh://aur@aur.archlinux.org/aboard-bin.git`. It writes `PKGBUILD` and `.SRCINFO` with `scripts/arch-package.ts`
and needs the `AUR_SSH_PRIVATE_KEY` secret, an SSH key on an AUR account (**My Account → SSH Public Key**). The
AUR's host key is pinned in the workflow. No AUR account exists yet, so the job skips.

After changing `scripts/arch-package.ts`, check that its `.SRCINFO` still matches what makepkg derives from the
`PKGBUILD`, on an Arch machine with a tarball from `pnpm desktop:package tar.gz`:

```sh
node scripts/arch-package.ts aboard-bin 0.0.0 "$(sha256sum apps/desktop/release/*-linux-x64.tar.gz | cut -d' ' -f1)" /tmp/aur
cp apps/desktop/release/*-linux-x64.tar.gz /tmp/aur/ && cd /tmp/aur
diff <(makepkg --printsrcinfo) .SRCINFO && makepkg -f   # no diff, then a package that builds
```

### What the Arch packages install

The tarball, with its own Electron, goes in `/opt/aboard`, plus `/usr/bin/aboard`, a desktop entry, the SVG
icon in the hicolor theme and the license. `/usr/bin/aboard` is [the command line](cli.md), which the system's `nodejs` runs; the desktop
entry starts the app at `/opt/aboard/aboard`. The dependencies are the libraries the bundled Electron links
against: the same set as the .deb, plus `alsa-lib`, which a minimal Arch install lacks, and `nodejs`. `aboard-insiders` adds the
`resources/package-type` marker.

### Switching from date versions

The first eight releases were named for their date, `v2026.10.21` to `v2026.11.13`. Every date version sorts
above every semver version (`2026.11.13` > `1.0.0`), so nothing moves from one to the other by itself:

- **The date tags were renamed.** The eight dated releases count as 0.1 to 0.8, so semver started at `v0.9.0`.
  Afterwards each was moved to a new tag on the same commit (`v2026.10.21` became `v0.1.0`, up to `v2026.11.13`
  as `v0.8.0`), its title and notes updated to match, and the old tag deleted with the release tags ruleset
  switched off for the run. Their files keep the date names and versions, and links with the old tags 404.
- **The pacman repo was restarted.** `aboard.db` was deleted from the `pacman` release by hand before the first
  semver release, so the job's "won't go back a version" check found no current version and published. A
  machine on a date version takes the semver package once with `sudo pacman -Sy aboard`, which warns of a
  downgrade and installs it; after that `pacman -Syu` works as before.
- **An app installed from a date release isn't offered the semver ones.** Its updater compares versions the same
  way. Install the newer release by hand once (the installer, AppImage or package from the release page).
- **Rebuilding one of them** with the workflow builds it afresh as its `v0.x` version and adds those files next
  to the dated ones. The pacman job leaves its repo alone, as the version is older than the current one; the AUR
  job has no such check.
- **GitHub's "Latest" badge** can go by version too. When publishing the first semver release, check **Set as
  the latest release** is ticked: the update feed is read from the latest release.

## Decisions

- **Release notes are written for the app.** Each body has user-facing Highlights above the generated list, and
  the app reads them from the releases API rather than from a file in the repo, so a release's notes can be fixed
  after it ships. A skill drafts them because it can read every PR; the user still reads and publishes.
- **Releases start from GitHub's release page.** Writing the notes, choosing the tag and publishing happen in
  one place, and the notes come from GitHub's generator. The cost is that the release is visible for a few
  minutes before its files are attached.
- **A job per OS for the desktop app.** Linux machines take a release as soon as their own package is there, whatever
  the Mac's runner queue or build does. All in one workflow, so the full run and the tag check guard the Mac app too.
- **Semver versions, three numbers.** `vMAJOR.MINOR.PATCH` allows any number of releases a day, so an
  urgent fix is a patch release rather than a wait for tomorrow's tag, and electron-builder requires semver
  anyway. The cost is that the version no longer says when a build is from.
- **Insiders pre-releases as `-rc.N` only.** Real users mean a release should run somewhere first. `-rc.N` is the
  one suffix with a pacman form (`1.5.0rc1`) that sorts below its release, and an rc of the release it will become
  lets an Insiders install move on to that release by itself. No build suffix (`+1`): nothing needs one.
- **The app picks the pre-release, not electron-updater.** With `allowPrerelease`, electron-updater's GitHub feed
  treats `rc` as a channel of its own and never offers an install on `-rc.N` the release that follows it, and it
  trusts the order of GitHub's Atom feed. So `allowPrerelease` stays off, and with Insiders on the app finds the
  newest release in the releases API and reads that release's own feed ([desktop](desktop.md#insiders)).
- **The tag and GitHub's pre-release box must agree.** An rc that became Latest would reach every install, and
  nothing could take it back; the workflow refuses it before building.
- **A second pacman package, not a testing repo.** One repo, one key and one line in `pacman.conf`; switching is
  installing the other package, which pacman already knows how to do with `provides`/`conflicts`.
- **`0.0.0` marks a build from source.** It is the one version that can't be a release, so a first release of
  `v0.1.0` is as good as `v1.0.0`.
- **The version lives in the tag, not in a commit.** Nothing has to be bumped and merged before a release.
- **Our own pacman repo, hosted in a release.** The AUR wasn't taking new accounts. A release holds files of
  any size without growing the git history, which 100 MB packages on a `gh-pages` branch would. The repo keeps
  only the newest version of each package, so there's no downgrading through pacman.
- **A signed repo.** pacman expects signatures, and a key only CI holds means a compromised GitHub session
  alone can't ship a package. The cost is one `pacman-key` step per machine.
- **An install script that pins the key's fingerprint.** Comparing a fingerprint by eye is the step people skip,
  so the script does it. The script itself isn't signed: someone who could replace the release's files could
  replace it too, which would reach new installs that run it, not machines that already trust the key. The Arch Linux
  guide keeps the manual steps for anyone who would sooner not run a script as root.
- **The script served from the `pacman` release, not from `main`.** What users run is what was released, at a URL
  next to the repo it sets up.
- **The repo in its own file, `/etc/pacman.d/aboard.conf`.** The script then adds one line to `pacman.conf` and
  never edits what's there, and removing the repo is deleting a file and that line.
- **`DatabaseRequired` in the script's config.** `repo-add --sign` already signs the database, so pacman can
  insist on it; without it pacman accepts an unsigned database.
- **The script stops at an existing `[aboard]` section.** Removing lines from a user's `pacman.conf` is theirs to
  do. The hand-made setup keeps updating, so stopping costs them nothing.
- **Packages with their own Electron.** They run exactly the Electron that CI built and tested, and install in
  seconds. Arch's `electron` packages move to new versions on their own schedule.
- **The AUR's .SRCINFO written in Node, not by makepkg.** The AUR job then needs no Arch container, and it's
  covered by the makepkg check above instead.
- **The installer isn't signed.** Signing needs a paid certificate; until then SmartScreen warns on first run.
- **Updates aren't signed either.** The updater checks the download against the sha512 in the feed, over HTTPS:
  the same trust as downloading the installer by hand. Once the installer is signed, `win.publisherName` in
  `package.ts` makes the updater check the signature too.
- **The feed goes up last.** GitHub has no atomic upload of several files, so ordering is what keeps an app from
  reading a feed whose installer isn't there yet.
- **Updates start with the release after the first one that has the updater.** An older install has no updater
  to ask, so it has to be updated by hand once.

## Alternatives considered

| Option                                            | Why not chosen                                                                                        |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Release on pushing a tag, with a draft made by CI | Two steps (tag, then edit the draft) instead of one page                                              |
| A workflow of its own for the Mac app             | It would have to repeat the full run's guard and the tag check                                        |
| Our own Mac machine as a runner, to skip the queue | The repository is public, so a pull request could run code on it                                     |
| Building Windows on Linux with Wine               | Saves a runner but needs Wine for the executable's icon and version info, and isn't tested on Windows |
| Date versions, `vYYYY.M.D` (the first releases, renamed `v0.1.0` to `v0.8.0`) | Says when a build is from, but only one release a day                                             |
| `vYYYY.M.N`, a counter within the month           | Any number of releases a day, but the version no longer says the date, and it isn't semver's meaning either |
| `vYYYY.MDD.N`, the date and a counter within the day | Works everywhere and sorts after the date versions, but it's an unusual form to read and type      |
| `vYYYY.M.D.N`, a fourth number                    | electron-builder rejects it: not semver                                                               |
| release-please, semantic-release or Changesets    | They replace the draft-and-publish flow with a release PR or a tag from CI, or add a changeset file to every PR |
| A nightly channel beside the releases             | Solves a different problem; a same-day fix needs a second release, not a second channel               |
| Insiders as `-beta.N`, with electron-updater's `allowPrerelease` | electron-updater knows `beta` as a channel, but it still trusts the Atom feed's order, and the name was chosen as `rc` |
| A separate Insiders app (its own name and data dir) | Its own data would keep a bad migration away from the real board, but then an rc isn't tested on the board it's for |
| A `[aboard-testing]` repo for pacman, as Arch's own testing repos | A second section and server in `pacman.conf`, and pacman would take both repos' packages under one name |
| Semver with a pacman `epoch=1`                    | Lets pacman upgrade from the date versions by itself, but the epoch stays in the package for good; not worth it with one known install |
| The pacman repo on GitHub Pages                   | Pages serves a branch, so every package would stay in the git history                                 |
| Versioned snapshots and a bootstrap repo in the install script, as OpenAI's has | They guard against a CDN serving half of a release; the job uploads the package before the database that lists it, so there's no such window |
| An unsigned pacman repo (`SigLevel = Never`)      | No key to manage, but pacman would install whatever is at the URL                                     |
| An Arch package built from source                 | Every install would download the dependencies and build the web app; slow, and not what CI tested     |

## Who reads the releases

The desktop app ([Updates](desktop.md#updates)) and Cortex ([New versions](cortex.md#new-versions)) both read them from GitHub's API
with `packages/contracts/src/releases.ts`. Cortex offers a release once it lists `SHA256SUMS-server.txt`, which
goes up [last](#the-servers-checksums-last). Older versions of Cortex also wait until the release is two hours old. So renaming or dropping that file, or changing the form of the tags, stops every Cortex from hearing of new versions.

### What an update of Cortex needs of a release

Cortex as a service [installs a release itself](cortex.md#cortex-updating-itself), and goes back to the one before when it
doesn't start. So:

- **The launcher carries the check** (`launcherScript` in `apps/server/scripts/tarball.ts`): it counts the starts of a version on
  trial and ends one that hangs. It is `sh` on Linux and macOS; `tarball.test.ts` runs it.
- **`update/mark.json` and `update/trial` are read by another version than the one that wrote them.** Only ever add to them.
- **A version that can't open the boards goes back** for everyone who updates to it. A migration that fails on real data shows
  as that, with its error on the page.

To try an update without publishing: build two versions with `pnpm server:package`, put each in a folder `v<version>` and
set `brandEnv("RELEASE_URL")` to the new one's `file:` address for the service. For the page to offer it, write it into
`cortex-releases.json` in the data dir. Do it in a container or a virtual machine, never on a computer whose boards matter.

## Code map

| File                                 | What it does                                                                     |
| ------------------------------------ | -------------------------------------------------------------------------------- |
| `.github/workflows/release.yml`      | Packages on Windows, macOS and Linux, uploads to the release, updates pacman and the AUR |
| `.github/workflows/full-run.yml`     | Every test and check on the release's commit, before anything else               |
| `.github/release.yml`                | How GitHub groups the generated notes                                            |
| `.claude/skills/release/SKILL.md`    | Drafts the next release, with its notes, for the user to publish                 |
| `.github/scripts/pacman-repo.sh`     | Builds and signs the pacman repo's package and database                          |
| `packaging/pacman-signing-key.asc`   | The public key the repo is signed with                                           |
| `packaging/install-arch.sh`          | What Arch users run: trusts the key, adds the repo, installs the package         |
| `.github/scripts/install-arch-test.sh` | Runs the install script in a throwaway Arch container                          |
| `.github/scripts/pacman-repo-test.sh` | Runs `pacman-repo.sh` through rcs and releases, and installs from the result    |
| `.github/workflows/arch-install.yml` | Shellcheck and the container test, when those scripts change                     |
| `scripts/check-copies.ts`            | Holds the script's repo name and URLs to `package.json`                          |
| `scripts/release-version.ts`         | Checks the tag (and that it agrees with the pre-release box), stamps the version into `package.json`, gives pacman's form |
| `packages/contracts/src/insiders.ts` | The Insiders package's name and the marker it writes, shared by the packaging and the app |
| `packages/contracts/src/releases.ts` | Reads GitHub's list of releases, for the desktop app and Cortex                   |
| `scripts/arch-package.ts`            | Writes the Arch `PKGBUILD` and `.SRCINFO`, for each package name                 |
| `apps/desktop/scripts/package.ts`    | electron-builder config and the targets for each OS                              |
