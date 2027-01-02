#!/usr/bin/env bash
# Has the cloud server's image update itself (docs/decisions/0060-the-image-starts-a-release-from-its-volume.md), to releases
# made from this checkout: one that works, one that doesn't start and comes back with its data, one that needs a newer image, a
# newer and an older image tag afterwards, a runner that follows, a stop at each stage, with a bucket
# and without, a full disk, a slow start on a host that checks its health, a list of boards the image can't read any more, a runner inside Cortex, and no volume to update on.
# cortex-image-test.sh runs it at its end. It needs Docker, and takes an image already built:
#
#   .github/scripts/cortex-image-update-test.sh <image>
# shellcheck disable=SC2154 # what it uses without setting is cortex-image-lib.sh's
set -euo pipefail

image=${1:?usage: cortex-image-update-test.sh <image>}
# shellcheck source=/dev/null
source "$(dirname "$0")/cortex-image-lib.sh"
work=$(mktemp -d)
trap 'cleanup; docker rmi -f "$run-image:old" "$run-image:newest" > /dev/null 2>&1 || true; rm -rf "$work"' EXIT

id=$(node -p 'require("./package.json").name')
is=$(node -p 'require("./package.json").version')
# The image takes this one's release on every computer (RELEASE_FOR in apps/server/src/updates/image.ts), a runner its own.
cortex_platform=linux-x64
platforms=("$cortex_platform")
[ "$(docker image inspect -f '{{.Architecture}}' "$image")" != arm64 ] || platforms+=(linux-arm64)
platform=${platforms[-1]}

# --- What it updates from and to ---

# version_as <folder> <version>: the servers in there say they are that version
version_as() {
  sed -i "s/version:\"${is//./\\.}\"/version:\"$2\"/" "$1"/*.mjs
  grep -q "version:\"$2\"" "$1"/*.mjs || fail "there is no version \"$is\" in the bundle to replace"
}

step "Makes releases of this checkout, and images of three versions"
{
  cat apps/cortex/Dockerfile
  # A release has the command line in it too, which the image doesn't.
  printf 'FROM build AS releases\nRUN pnpm install --frozen-lockfile --ignore-scripts --filter "@repo/cli..."\n'
  printf 'RUN pnpm --filter @repo/server bundle --tarballs %s\n' "${platforms[*]}"
  printf 'FROM scratch\nCOPY --from=releases /src/apps/server/release /\n'
} > "$work/Dockerfile"
cp apps/cortex/Dockerfile.dockerignore "$work/Dockerfile.dockerignore"
docker buildx build --quiet -f "$work/Dockerfile" --output "type=local,dest=$work/built" . > /dev/null
mkdir "$work/releases" "$work/unpacked"
for each in "${platforms[@]}"; do tar -xzf "$work/built/$id-server-$is-$each.tar.gz" -C "$work/unpacked"; done

# release <version>: a folder to change it in, and publish <version>, which packs it
release() {
  folder=$work/unpacked/$id-server-$1-$cortex_platform
  cp -a "$work/unpacked/$id-server-$is-$cortex_platform" "$folder"
  echo "$1" > "$folder/VERSION"
  version_as "$folder/lib" "$1"
  # Each brings the data up to date in a way no version before it knows.
  echo "CREATE TABLE made_by_the_update (v TEXT);" > "$folder/lib/migrations/900_test.sql"
}
publish() {
  local each name
  for each in "${platforms[@]}"; do
    name=$id-server-$1-$each
    if [ "$each" != "$cortex_platform" ]; then
      cp -a "$work/unpacked/$id-server-$1-$cortex_platform" "$work/unpacked/$name"
      cp "$work/unpacked/$id-server-$is-$each/lib/node" "$work/unpacked/$name/lib/node"
    fi
    tar -czf "$work/releases/$name.tar.gz" -C "$work/unpacked" "$name"
  done
}
old=9.1.0 good=9.2.0 broken=9.3.0 relisted=9.3.5 needy=9.4.0 newest=9.5.0

release $good
# With /data/hold it hangs once it has changed the data, until that is gone.
mv "$folder/lib/server.mjs" "$folder/lib/real.mjs"
cat > "$folder/lib/server.mjs" << 'JS'
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
if (existsSync("/data/hold") && process.argv.length === 2) {
  const db = new DatabaseSync("/data/data.sqlite", { timeout: 5000 });
  db.exec(`UPDATE settings SET value_json = '"changed on trial"' WHERE key = 'image-test'`);
  db.close();
  console.log("holding");
  while (existsSync("/data/hold")) await new Promise((resolve) => setTimeout(resolve, 100));
}
await import("./real.mjs");
JS
publish $good
release $broken
echo "UPDATE settings SET value_json = '\"changed on trial\"' WHERE key = 'image-test';" > "$folder/lib/migrations/901_test.sql"
echo "CREATE TABLE this is not SQL;" > "$folder/lib/migrations/902_test.sql"
publish $broken
# Leaves the list of boards as no version before it can read it, and ends.
release $relisted
mv "$folder/lib/server.mjs" "$folder/lib/real.mjs"
cat > "$folder/lib/server.mjs" << 'JS'
import { DatabaseSync } from "node:sqlite";
if (process.argv.length === 2) {
  const db = new DatabaseSync("/data/server.sqlite", { timeout: 5000 });
  db.exec("ALTER TABLE boards RENAME TO boards_as_the_update_has_them");
  db.close();
  process.exit(1);
}
await import("./real.mjs");
JS
publish $relisted
release $needy
echo 999 > "$folder/IMAGE_LEVEL"
publish $needy
(cd "$work/releases" && sha256sum -- *.tar.gz > SHA256SUMS-server.txt)
docker volume create "$run-releases" > /dev/null
docker create --name "$run-files" -v "$run-releases:/releases" "$image" > /dev/null
docker cp -q "$work/releases/." "$run-files:/releases"
docker rm "$run-files" > /dev/null

# image_as <tag> <version> [migration]
image_as() {
  docker run --name "$run-make" --entrypoint sh "$image" -c "
    sed -i 's/version:\"${is//./\\.}\"/version:\"$2\"/' /app/cortex.mjs /app/entrypoint.mjs
    ${3:+echo '$3' > /app/migrations/900_test.sql}" > /dev/null
  docker commit --change 'ENTRYPOINT ["node", "/app/entrypoint.mjs"]' --change 'CMD []' "$run-make" "$run-image:$1" > /dev/null
  docker rm "$run-make" > /dev/null
}
image_as old $old
image_as newest $newest "CREATE TABLE made_by_the_update (v TEXT);"
image=$run-image:old

# --- What is asked of it ---

updates=("${inside[@]}" -v "$run-releases:/releases:ro" -e "${prefix}_RELEASE_URL=file:///releases")

# listing <version>: what is kept of GitHub's list of releases when that is the newest
listing() {
  node -p 'JSON.stringify({ fetchedAt: new Date().toISOString(), releases: [{ version: process.argv[1], prerelease: false,
    url: "https://example.com", publishedAt: "2026-01-01T00:00:00Z", complete: true }] })' "$1"
}

# offer <version>: has the next server on the volume find that one. It reads the list once.
offer() {
  docker run --rm -v "$volume:/data" --entrypoint sh "$image" -c 'printf %s "$1" > /data/cortex-releases.json' sh "$(listing "$1")"
}

# runs <version>: waits until that version answers
runs() {
  local says=
  for _ in $(seq 120); do
    says=$(docker exec "$server" wget -q -O - http://127.0.0.1:4319/api/health 2> /dev/null) || says=
    grep -qF "\"version\":\"$1\"" <<< "$says" && return
    sleep 0.5
  done
  fail "version $1 never answered, but: $says"
}

update_state() {
  api GET /api/cortex-update
}

# update_to <version>: the button
update_to() {
  api POST /api/cortex-update "{\"version\":\"$1\"}" > /dev/null
}

# outcome <JSON it has to contain>...: waits until the last update has ended like that, through the restarts
outcome() {
  local found='no answer' want missing=
  for _ in $(seq 120); do
    found=$(update_state 2> /dev/null) && found=$(node -p 'JSON.stringify(JSON.parse(process.argv[1]).outcome)' "$found")
    missing=
    for want in "$@"; do grep -qF -- "$want" <<< "$found" || missing=$want; done
    [ -z "$missing" ] && return
    sleep 0.5
  done
  fail "the update should have ended with $missing, not $found"
}

# on_volume <script>: with "${beside[@]}" mounted too
beside=()
on_volume() {
  docker run --rm -v "$volume:/data" "${beside[@]}" --entrypoint sh "$image" -c "$1"
}

stage() {
  on_volume 'cat /data/install/update/mark.json 2> /dev/null || true' | sed -n 's/.*"stage": "\([a-z]*\)".*/\1/p'
}

migrated() {
  grep -q made_by_the_update <<< "$(sql "SELECT name FROM sqlite_master WHERE name = 'made_by_the_update'" "$@")"
}

# machine: how the one machine is connected, and its version
machine() {
  api GET /api/fleet | node -p 'const [m] = JSON.parse(require("node:fs").readFileSync(0, "utf8")).machines; m ? [m.connection, m.version].join(" ") : "none"'
}

# followed <version> <container>: waits until the machine, whose runner is in that container, is connected on it
followed() {
  local found=
  for _ in $(seq 120); do
    found=$(machine)
    [ "$found" = "connected $1" ] && return
    sleep 0.5
  done
  docker logs "$2" 2>&1 | tail -20 >&2
  fail "the runner should be connected on $1, and is: $found"
}

# ended: waits for the container to end by itself
ended() {
  timeout 60 docker wait "$server" > /dev/null || fail "it didn't end"
}

# --- A volume and no bucket, on a host that starts the container again ---

on_a_volume() {
  server=$run-plain
  new_volume plaindata
  offer $good
  start "${updates[@]}" --restart unless-stopped
  runs $old
  local other state runner=$run-runner code
  other=$(api POST /api/boards '{"name":"Work","color":200}' | field id)
  write "before the update"
  write "work before the update" "$other"
  state=$(update_state)
  for want in '"updatesItself":true' "\"image\":{\"version\":\"$old\",\"volume\":true}" "\"version\":\"$good\""; do
    grep -qF "$want" <<< "$state" || fail "the update should be offered: $state"
  done

  # A runner the install script would have made, on the old version, whose service is a loop here.
  code=$(api POST /api/fleet/join-codes '{}' | field code)
  docker run -d --name "$runner" --network "container:$server" -v "$run-releases:/releases:ro" \
    -e "${prefix}_RELEASE_URL=file:///releases" -e "${prefix}_SERVICE=1" debian:stable-slim sh -c "
      mkdir -p /srv/share/releases
      tar -xzf /releases/$id-server-$good-$platform.tar.gz -C /srv/share/releases
      cd /srv/share && mv releases/$id-server-$good-$platform releases/$id-server-$old-$platform
      ln -s releases/$id-server-$old-$platform current
      sed -i 's/version:\"$good\"/version:\"$old\"/' current/lib/real.mjs
      rm current/lib/migrations/900_test.sql
      current/bin/$id-server connect http://127.0.0.1:4319 $code
      while :; do current/bin/$id-server --runner; sleep 1; done" > /dev/null
  followed $old "$runner"

  update_to $good
  runs $good
  outcome '"result":"done"' "\"from\":\"$old\"" "\"to\":\"$good\""
  holds "before the update"
  holds "work before the update" "$other"
  migrated "$other" || fail "the new version didn't bring the second board up to date"
  grep -qF "\"image\":{\"version\":\"$old\"" <<< "$(update_state)" || fail "it should say the image is still $old"
  [ -z "$(docker exec "$server" find /data/install -name node -type f)" ] || fail "it kept the release's own Node"
  [ "$(docker exec "$server" sh -c 'stat -c %U /proc/1')" = node ] || fail "it runs as root"
  # The runner has the container's network, which is a new one since.
  docker restart -t 2 "$runner" > /dev/null
  followed $good "$runner"
  docker rm -f "$runner" > /dev/null
  echo "updated, and the runner followed"

  offer $broken
  docker restart "$server" > /dev/null
  runs $good
  write "before the broken one"
  update_to $broken
  logged "$good → $broken"
  outcome '"result":"failed"' '"cameBack":true' "\"to\":\"$broken\""
  runs $good
  holds "before the broken one"
  holds "work before the update" "$other"
  docker exec "$server" sh -c '! ls /data/install/releases | grep -q "$1"' sh $broken || fail "it kept the release that doesn't start"
  echo "a release that doesn't start came back with its data"

  offer $needy
  docker restart "$server" > /dev/null
  runs $good
  update_to $needy
  outcome '"needsImage":true' '"cameBack":false'
  docker restart "$server" > /dev/null
  runs $good
  outcome '"needsImage":true'
  echo "a release that needs a newer image was left alone"

  # The host makes a new container at the old tag, and then the owner sets a newer one.
  start "${updates[@]}"
  runs $good
  holds "before the broken one"
  docker exec "$server" node /app/entrypoint.mjs sign-in devices > "$work/devices"
  grep -qF "node /app/entrypoint.mjs sign-in allow" "$work/devices" || fail "sign-in names the wrong command: $(cat "$work/devices")"
  docker stop -t 30 "$server" > /dev/null
  image=$run-image:newest
  start "${updates[@]}"
  runs $newest
  holds "before the broken one"
  [ -z "$(docker exec "$server" ls /data/install/releases)" ] || fail "the release the image overtook is still there"
  docker rm -f "$server" > /dev/null
  image=$run-image:old
  refuses "was last used by a newer version" -v "$volume:/data" "${updates[@]}"
  echo "a newer tag took over, and an older one after it was refused"
}

# --- With a bucket, whose copy has to be the one that runs ---

with_a_bucket() {
  server=$run-bucket
  local copied=("${updates[@]}" "${bucket[@]}" -e "${prefix}_BUCKET_PATH=updating") other
  new_volume bucketdata
  offer $broken
  start "${copied[@]}" --restart always
  runs $old
  other=$(api POST /api/boards '{"name":"Work","color":200}' | field id)
  write "before the update"
  write "work before the update" "$other"
  sleep 2
  update_to $broken
  outcome '"result":"failed"' '"cameBack":true'
  runs $old
  holds "before the update"
  write "after the way back"
  docker stop -t 30 "$server" > /dev/null
  new_volume bucketback
  start "${copied[@]}"
  runs $old
  holds "after the way back"
  holds "work before the update" "$other"
  if migrated || migrated "$other"; then fail "the bucket has data of the version that didn't work"; fi
  echo "after the way back the bucket has the old version's data"

  docker stop -t 30 "$server" > /dev/null
  offer $good
  # A new container is a new browser here, and only the first can manage Cortex by itself.
  start "${copied[@]}" --restart always
  runs $old
  api GET /api/boards > /dev/null
  local browser
  browser=$(docker exec "$server" node /app/entrypoint.mjs sign-in devices | sed -n "s/^\([^ ]*\)  \(asks to\|can't\) manage .*/\1/p" | head -1)
  [ -z "$browser" ] || docker exec "$server" node /app/entrypoint.mjs sign-in allow "$browser" > /dev/null
  update_to $good
  runs $good
  outcome '"result":"done"'
  write "from the new version"
  docker stop -t 30 "$server" > /dev/null
  new_volume bucketnew
  refuses "was last used by a newer version" -v "$volume:/data" "${copied[@]}"
  new_volume bucketnewest
  image=$run-image:newest
  start "${copied[@]}"
  runs $newest
  holds "from the new version"
  migrated "$other" || fail "the bucket hasn't got the second board as the new version made it"
  stop
  echo "after the update the bucket has the new version's data, and an image that is too old leaves it alone"
}

# --- Stopped at each stage, on a host that leaves the next start to its owner ---

# asked_on <volume> [docker arguments...]: up to where Cortex has ended for the update
asked_on() {
  new_volume "$1"
  shift
  offer $good
  start "${updates[@]}" "$@"
  runs $old
  write "before the update"
  on_volume 'touch /data/hold'
  update_to $good
  ended
  [ "$(docker inspect -f '{{.State.ExitCode}}' "$server")" != 0 ] || fail "a host that restarts after a failure wouldn't have"
  [ "$(stage)" = asked ] || fail "it should have stopped with the update asked for, not at: $(stage)"
}

holding() {
  for _ in $(seq 120); do
    grep -qF holding <<< "$(docker logs --since "$1" "$server" 2>&1)" && return
    sleep 0.25
  done
  fail "the new version didn't get as far as changing the data"
}

stopped_halfway() {
  server=$run-$1
  local since at
  shift
  asked_on "$server-asked" "$@"
  # Killed while it copies: a copy that is only half there.
  on_volume 'mkdir -p /data/update-copy && echo half > /data/update-copy/data.sqlite && sed -i "s/\"asked\"/\"copying\"/" /data/install/update/mark.json'
  docker start "$server" > /dev/null
  runs $old
  outcome '"result":"failed"' "cut short while the data was being copied"
  holds "before the update"
  echo "stopped while copying: the old version, with its data"

  # On trial: killed twice, healthy meanwhile, and it goes on.
  update_to $good
  ended
  for _ in 1 2; do
    since=$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)
    docker start "$server" > /dev/null
    holding "$since"
    [ "$(stage)" = trying ] || fail "it should be on trial, not at: $(stage)"
    docker exec "$server" node /app/entrypoint.mjs health || fail "it isn't healthy on trial, so a host may end it"
    if docker exec "$server" node /app/entrypoint.mjs sign-in devices > /dev/null 2>&1; then fail "sign-in ran on data on trial"; fi
    docker kill "$server" > /dev/null
  done
  # A host that stops it is listened to.
  since=$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)
  docker start "$server" > /dev/null
  holding "$since"
  at=$SECONDS
  docker stop -t 30 "$server" > /dev/null
  [ $((SECONDS - at)) -lt 15 ] || fail "it didn't stop on trial when asked to"
  # That was the third start, so the next brings the old version back. Killed there, it is at \`back\`.
  on_volume 'sed -i "s/\"trying\"/\"back\"/" /data/install/update/mark.json'
  docker start "$server" > /dev/null
  runs $old
  outcome '"cameBack":true'
  holds "before the update"
  echo "stopped on trial and on the way back: the old version, with its data"

  update_to $good
  ended
  since=$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)
  docker start "$server" > /dev/null
  holding "$since"
  docker kill "$server" > /dev/null
  on_volume 'rm /data/hold'
  docker start "$server" > /dev/null
  runs $good
  outcome '"result":"done"'
  echo "stopped on trial, and done at the next start"
}

# The disk is full after the new version's first start, so its next one can't be counted. Only what is written down of the update
# is on that disk, as Cortex takes no update with its data in memory, and a small disk of another kind needs root.
full_disk() {
  server=$run-full
  local since
  docker volume create --opt type=tmpfs --opt device=tmpfs --opt o=size=64k "$run-fullupdate" > /dev/null
  beside=(-v "$run-fullupdate:/data/install/update")
  # What is on it is there for as long as a container has it.
  docker run -d --name "$run-keeper" "${beside[@]}" --entrypoint sleep "$image" 600 > /dev/null
  asked_on fulldata "${beside[@]}"
  since=$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)
  docker start "$server" > /dev/null
  holding "$since"
  docker kill "$server" > /dev/null
  if docker exec "$run-keeper" sh -c 'cat /dev/zero > /data/install/update/filler' 2> /dev/null; then fail "the disk isn't full"; fi
  docker start "$server" > /dev/null
  runs $old
  logged "its start couldn't be written down"
  holds "before the update"
  echo "on a full disk: the old version, with its data"
}

# A slow update on a host that asks /api/health from outside and stops what misses three in a row, as Railway does, only sooner.
slow_update() {
  server=$run-slow
  local host=$run-host says tries
  asked_on slowdata
  # Listening beyond the container from here on, and under Litestream.
  start -v "$run-releases:/releases:ro" "${bucket[@]}" -e "${prefix}_BUCKET_PATH=slow"
  for _ in $(seq 120); do
    grep -qF "starting $good from the volume" <<< "$(docker logs "$server" 2>&1)" && break
    sleep 0.25
  done
  docker run -d --name "$host" --network "$run" --entrypoint sh "$image" -c "
    missed=0
    while [ \$missed -lt 3 ]; do
      if wget -q -T 10 -O /dev/null http://$server:4319/api/health; then missed=0; echo answered; else missed=\$((missed + 1)); echo missed; fi
      sleep 1
    done" > /dev/null
  holding 2000-01-01
  sleep 10
  says=$(docker exec "$host" wget -q -O - "http://$server:4319/api/health") || fail "nothing answers the health check during the update"
  grep -qF '"updating":true' <<< "$says" || fail "it should say that it is being updated: $says"
  if docker exec "$host" wget -q -O /dev/null "http://$server:4319/"; then fail "it answers more than the health check during the update"; fi
  on_volume 'rm /data/hold'
  runs $good
  sleep 5
  [ "$(docker inspect -f '{{.State.Running}}' "$host")" = true ] || fail "the host would have stopped it: $(docker logs "$host" 2>&1)"
  says=$(docker logs "$host" 2>&1 | grep -cx answered)
  [ "$says" -ge 10 ] || fail "only $says health checks were answered"
  tries=$(docker logs "$server" 2>&1 | grep -cF "starting $good from the volume")
  [ "$tries" = 1 ] || fail "it took $tries tries"
  says=$(on_volume 'cat /data/install/update/outcome.json')
  grep -qF '"result": "done"' <<< "$says" || fail "the update should be done: $says"
  echo "slow, and never without an answer for the host's health check: done at the first try"
}

# A new version's try left a list of boards the image can't read, which it does at each start with a bucket.
list_changed() {
  server=$run-list
  local copied=("${updates[@]}" "${bucket[@]}" -e "${prefix}_BUCKET_PATH=relisted") other
  new_volume listdata
  offer $relisted
  start "${copied[@]}" --restart always
  runs $old
  other=$(api POST /api/boards '{"name":"Work","color":200}' | field id)
  write "work before the update" "$other"
  update_to $relisted
  outcome '"result":"failed"' '"cameBack":true' "$relisted ended 3 times while it was starting"
  runs $old
  holds "work before the update" "$other"
  echo "a try that spoiled the list of boards: the old version, with its data"
}

# A runner inside Cortex, whose folder is no part of the copy: it opens it only once the new version is there to stay.
own_runner() {
  server=$run-own
  new_volume owndata
  offer $broken
  local own=("${updates[@]}" -e "${prefix}_LOCAL_RUNNER=on" -e "${prefix}_RUNNER_HOME=/data/runner" --restart unless-stopped)
  start "${own[@]}"
  runs $old
  followed $old "$server"
  update_to $broken
  outcome '"result":"failed"' '"cameBack":true'
  runs $old
  followed $old "$server"
  offer $good
  docker restart "$server" > /dev/null
  runs $old
  followed $old "$server"
  update_to $good
  outcome '"result":"done"'
  runs $good
  followed $good "$server"
  echo "with a runner inside it, updated and came back, and the runner with it"
}

# without_a_volume <name> [docker arguments...]
without_a_volume() {
  server=$run-$1
  shift
  docker run -d --name "$server" --network "$run" "${settings[@]}" "${updates[@]}" "$@" --entrypoint sh "$image" \
    -c 'printf %s "$1" > /data/cortex-releases.json; exec node /app/entrypoint.mjs' sh "$(listing $good)" > /dev/null
  runs $old
  local state
  state=$(update_state)
  grep -qF '"updatesItself":false' <<< "$state" || fail "it can't update itself without a volume: $state"
  grep -qF '"volume":false' <<< "$state" || fail "it should say there is no volume: $state"
  logged "isn't on a volume that outlasts this container"
  grep -qF "\"version\":\"$good\"" <<< "$state" || fail "the page should still say that $good is out: $state"
  state=$(update_to $good 2>&1) && fail "it took an update without a volume"
  grep -qF "can't update itself" <<< "$state" || fail "the refusal should say why: $state"
  echo "no update is offered without a volume"
}

step "Updates itself, side by side: with a volume, with a bucket, stopped halfway with and without one, on a full disk, slowly under a host that checks its health, with a spoiled list of boards, with a runner inside, and without a volume"
parts=("on_a_volume" "with_a_bucket" "stopped_halfway halfway" "stopped_halfway halfbucket bucketed" "full_disk" "slow_update" "list_changed" "own_runner" "without_a_volume none"
  "without_a_volume memory intmpfs")
pids=()
for n in "${!parts[@]}"; do
  read -ra part <<< "${parts[$n]}"
  # The bucket's settings are several words each.
  [ "${part[2]:-}" = bucketed ] && part=("${part[@]:0:2}" "${bucket[@]}" -e "${prefix}_BUCKET_PATH=halfway")
  [ "${part[2]:-}" = intmpfs ] && part=("${part[@]:0:2}" --tmpfs /data)
  (
    trap - EXIT
    "${part[@]}"
  ) > "$work/part-$n" 2>&1 &
  pids+=($!)
done
failed=0
for n in "${!parts[@]}"; do
  wait "${pids[$n]}" || failed=1
  printf '\n-- %s\n' "${parts[$n]}"
  cat "$work/part-$n"
done
[ "$failed" = 0 ] || exit 1

printf '\nThe image updates itself.\n'
