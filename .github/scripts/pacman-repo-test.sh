#!/usr/bin/env bash
# Runs .github/scripts/pacman-repo.sh through a run of releases, the way the release workflow does, and checks what
# the repo serves after each: a normal release, two Insiders pre-releases, a rebuild of an older one and the normal
# release they lead to. Then installs from the result with pacman. It builds from stand-in tarballs and signs with a
# throwaway key, so it needs no release; it changes the system's pacman setup, so it's for a throwaway container, as
# root, from the repo root (the Arch install workflow):
#
#   docker run --rm -v "$PWD":/src:ro -w /src archlinux:base-devel .github/scripts/pacman-repo-test.sh
set -euo pipefail

pacman -Syu --noconfirm --needed nodejs > /dev/null

repo=$(node -p 'require("./package.json").name')
insiders=$repo-insiders
work=$(mktemp -d)
served=$work/served
mkdir -p "$served"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

step() {
  printf '\n== %s\n' "$*"
}

# A throwaway signing key, in place of the PACMAN_GPG_PRIVATE_KEY secret.
keys=$(mktemp -d)
GNUPGHOME=$keys gpg --batch --passphrase '' --quick-generate-key pacman-repo-test ed25519 sign never 2> /dev/null
GNUPGHOME=$keys gpg --batch --armor --export pacman-repo-test > "$work/public.asc"
export PACMAN_GPG_PRIVATE_KEY
PACMAN_GPG_PRIVATE_KEY=$(GNUPGHOME=$keys gpg --batch --armor --export-secret-keys pacman-repo-test)

# A stand-in for the release's Linux tarball: what the PKGBUILD copies, not a working app.
tarball() {
  local dir=$work/tarballs/$repo-$1-linux-x64
  mkdir -p "$dir/resources/web/favicons" "$dir/resources/server"
  echo "console.log('cli', '$1', ...process.argv.slice(2))" > "$dir/resources/server/cli.mjs"
  printf '#!/bin/sh\necho %s\n' "$1" > "$dir/$repo"
  chmod +x "$dir/$repo"
  echo '<svg xmlns="http://www.w3.org/2000/svg"/>' > "$dir/resources/web/favicons/a-card.svg"
  echo "license" > "$dir/LICENSE"
  tar -C "$work/tarballs" -czf "$dir.tar.gz" "$repo-$1-linux-x64"
  echo "$dir.tar.gz"
}

# release <version> <prerelease>: what the pacman job does. `served` stands in for the `pacman` release: the job
# uploads what's new and deletes what the out folder doesn't hold, so afterwards it holds exactly that folder.
release() {
  local out=$work/out current=$work/current
  rm -rf "$out" "$current"
  cp -a "$served" "$current"
  .github/scripts/pacman-repo.sh "$1" "$2" "$(tarball "$1")" "$current" "$out"
  if [ -e "$out/$repo.db" ]; then
    rm -rf "$served"
    cp -a "$out" "$served"
  fi
}

# The package versions the served database lists, one "<name> <version>" per line.
listed() {
  local entry
  for entry in $(tar -tf "$served/$repo.db" | grep '/desc$'); do
    tar -xOf "$served/$repo.db" "$entry" |
      awk '/^%NAME%$/ { getline; n = $0 } /^%VERSION%$/ { getline; v = $0 } END { print n, v }'
  done | sort
}

expect_listed() {
  local want
  want=$(printf '%s\n' "$@" | sort)
  [ "$(listed)" = "$want" ] || fail "the database lists $(listed | paste -sd,), expected $(paste -sd, <<< "$want")"
  # Exactly the listed packages and their signatures, the database and the installer: nothing left behind.
  local files
  files=$(find "$served" -mindepth 1 -printf '%f\n' | sort)
  local expected
  expected=$(
    for line in "$@"; do
      read -r name version <<< "$line"
      echo "$name-$version-x86_64.pkg.tar.zst"
      echo "$name-$version-x86_64.pkg.tar.zst.sig"
    done
    printf '%s\n' "$repo.db" "$repo.db.sig" "$repo.files" "$repo.files.sig" install-arch.sh
  )
  [ "$files" = "$(sort <<< "$expected")" ] || fail "the repo serves: $(paste -sd' ' <<< "$files")"
}

step "A normal release starts both packages"
release 1.4.0 false
expect_listed "$repo 1.4.0-1" "$insiders 1.4.0-1"
cp "$served/$repo-1.4.0-1-x86_64.pkg.tar.zst" "$work/stable-1.4.0.pkg.tar.zst"

step "An rc goes to the insiders package only, and the stable one is carried over as it was"
release 1.5.0-rc.1 true
expect_listed "$repo 1.4.0-1" "$insiders 1.5.0rc1-1"
cmp -s "$served/$repo-1.4.0-1-x86_64.pkg.tar.zst" "$work/stable-1.4.0.pkg.tar.zst" ||
  fail "the stable package was rebuilt by an rc"

step "A second rc replaces the first"
release 1.5.0-rc.2 true
expect_listed "$repo 1.4.0-1" "$insiders 1.5.0rc2-1"

step "A rebuild of an older rc changes nothing"
cp -a "$served" "$work/before"
release 1.5.0-rc.1 true
diff -r "$work/before" "$served" > /dev/null || fail "a rebuild of rc.1 changed the repo"

step "Installs: the stable package stays on 1.4.0, the insiders package is on the rc"
# pacman downloads as its own unprivileged user.
chmod -R a+rX "$work"
pacman-key --init > /dev/null
pacman-key --add "$work/public.asc" > /dev/null
pacman-key --lsign-key pacman-repo-test > /dev/null
printf '\n[%s]\nSigLevel = Required DatabaseRequired\nServer = file://%s\n' "$repo" "$served" >> /etc/pacman.conf
pacman -Sy --noconfirm "$repo" > /dev/null
[ "$("/opt/$repo/$repo")" = 1.4.0 ] || fail "the stable package isn't 1.4.0"
[ "$("$repo" boards list)" = "cli 1.4.0 boards list" ] || fail "$repo doesn't run the command line"
grep -Fxq "Exec=/opt/$repo/$repo %U" "/usr/share/applications/$repo.desktop" || fail "the menu entry doesn't start the app"
[ ! -e "/opt/$repo/resources/package-type" ] || fail "the stable package marks itself as insiders"
# pacman's default for removing a conflicting package is no.
pacman -S "$insiders" < <(yes y) > /dev/null
# -Q finds a package by what it provides too, so it would answer with the insiders one.
! grep -Fxq "$repo" < <(pacman -Qq) || fail "$repo is still installed beside $insiders"
[ "$("/opt/$repo/$repo")" = 1.5.0-rc.2 ] || fail "the insiders package isn't on 1.5.0-rc.2"
grep -Fxq pacman-insiders "/opt/$repo/resources/package-type" || fail "the insiders package doesn't mark itself"

step "The normal release moves both packages on, and the insiders install takes it"
release 1.5.0 false
expect_listed "$repo 1.5.0-1" "$insiders 1.5.0-1"
chmod -R a+rX "$work"
pacman -Syu --noconfirm > /dev/null
[ "$("/opt/$repo/$repo")" = 1.5.0 ] || fail "the insiders install didn't move on to 1.5.0"

step "A rebuild of an older normal release changes nothing"
rm -rf "$work/before"
cp -a "$served" "$work/before"
release 1.4.0 false
diff -r "$work/before" "$served" > /dev/null || fail "a rebuild of 1.4.0 changed the repo"

printf '\nAll passed.\n'
