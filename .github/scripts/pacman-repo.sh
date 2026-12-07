#!/usr/bin/env bash
# Builds the pacman repo's packages for a release, then signs them and a repo database listing the newest of each.
# Runs as root in an archlinux:base-devel container with nodejs, from the repo root (the release workflow's pacman job):
#
#   PACMAN_GPG_PRIVATE_KEY=... .github/scripts/pacman-repo.sh <version> <prerelease> <linux tarball> <current> <out dir>
#
# <version> is the release's (1.5.0 or 1.5.0-rc.1) and <prerelease> is true for an Insiders pre-release. <current> is a
# folder with what the repo serves now (its <repo>.db and package files, from the `pacman` release); it may be empty.
#
# The repo holds two packages: <repo>, which gets normal releases only, and <repo>-insiders, which gets every release.
# Each one this release is for is built, unless the repo already has it at this version or a newer one (a rebuild of an
# older release); every other is carried over from <current> as it is. <out dir> ends up holding exactly the files the
# `pacman` release serves, or nothing when no package changed. docs/features/releases.md has the rest.
set -euo pipefail

version=$1
prerelease=$2
tarball=$(realpath "$3")
current=$(realpath "$4")
out=$(realpath -m "$5")
repo=$(node -p 'require("./package.json").name')
insiders="$repo-insiders"
installer=$(realpath packaging/install-arch.sh)
# pacman's spelling of the version, as scripts/release-version.ts `pacmanVersion` writes it: 1.5.0-rc.1 → 1.5.0rc1.
pkgver=${version/-rc./rc}
sha256=$(sha256sum "$tarball" | cut -d' ' -f1)
work=$(mktemp -d)
staged=$(mktemp -d)
# makepkg refuses to run as root, so it builds as this user.
id builder &>/dev/null || useradd --create-home builder
chown builder "$work"

case "$prerelease" in
  true) wanted=("$insiders") ;;
  false) wanted=("$repo" "$insiders") ;;
  *) echo "<prerelease> is true or false, not '$prerelease'." >&2; exit 2 ;;
esac

GNUPGHOME=$(mktemp -d)
export GNUPGHOME
gpg --batch --import <<< "$PACMAN_GPG_PRIVATE_KEY"
key=$(gpg --batch --with-colons --list-secret-keys | awk -F: '$1 == "fpr" { print $10; exit }')

# "<version> <file name>" of a package in the current database, or nothing when it isn't there.
served() {
  local db="$current/$repo.db" entry desc
  [ -e "$db" ] || return 0
  for entry in $(tar -tf "$db" | grep '/desc$'); do
    desc=$(tar -xOf "$db" "$entry")
    if [ "$(awk '/^%NAME%$/ { getline; print; exit }' <<< "$desc")" = "$1" ]; then
      awk '/^%VERSION%$/ { getline; v = $0 } /^%FILENAME%$/ { getline; f = $0 } END { print v, f }' <<< "$desc"
      return 0
    fi
  done
}

build() {
  local name=$1 dir="$work/$1" file
  node scripts/arch-package.ts "$name" "$version" "$sha256" "$dir"
  # Already in the build folder under its source name, so makepkg doesn't download it again.
  cp "$tarball" "$dir/$repo-$version-linux-x64.tar.gz"
  chown -R builder "$dir"
  # --nodeps: the runtime libraries aren't needed to repackage a build.
  su builder -c "cd '$dir' && PKGEXT=.pkg.tar.zst makepkg --nodeps --noconfirm"
  file="$name-$pkgver-1-x86_64.pkg.tar.zst"
  cp "$dir/$file" "$staged/"
  gpg --batch --local-user "$key" --detach-sign "$staged/$file"
}

changed=false
for name in "$repo" "$insiders"; do
  read -r have file <<< "$(served "$name")" || true
  if [[ " ${wanted[*]} " == *" $name "* ]]; then
    if [ -z "$have" ] || [ "$(vercmp "$pkgver-1" "$have")" -gt 0 ]; then
      build "$name"
      changed=true
      continue
    fi
    echo "The repo already has $name $have, so it keeps it rather than $pkgver-1."
  fi
  if [ -n "$have" ]; then
    # Carried over byte for byte, with the signature CI made when it was built.
    cp "$current/$file" "$current/$file.sig" "$staged/"
    gpg --batch --verify "$staged/$file.sig" "$staged/$file"
  fi
done

rm -rf "$out"
mkdir -p "$out"
if [ "$changed" = false ]; then
  echo "No package changed, so the repo stays as it is."
  exit 0
fi

cp "$staged"/* "$out/"
# The one-command installer is served from the release too. It has to be here: publishing deletes every asset
# that isn't in this folder.
install -m 644 "$installer" "$out/install-arch.sh"
cd "$out"
repo-add --sign --key "$key" "$repo.db.tar.zst" ./*.pkg.tar.zst

# repo-add leaves `<repo>.db` and `<repo>.files` (and their .sig) as symlinks to the archives. pacman fetches those
# names, and a release can't hold symlinks, so the archives take the names instead.
for name in db files; do
  for sig in "" .sig; do
    rm "$repo.$name$sig"
    mv "$repo.$name.tar.zst$sig" "$repo.$name$sig"
  done
done
for file in ./*.pkg.tar.zst "$repo.db" "$repo.files"; do
  gpg --batch --verify "$file.sig" "$file"
done
ls -l
