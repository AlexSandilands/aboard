#!/usr/bin/env bash
# Runs the cloud server's image as a host would, with a throwaway volume and an S3 server beside it: what it refuses,
# a start without a bucket, a copy in the bucket, the board back on an empty volume with its pasted images, one restored
# to an earlier time, a server move's copy switched to before Litestream starts, several boards and an older bucket with one, and a backup pushed over SSH to a git server that stands in for GitHub (the Cortex image workflow).
# At the end cortex-image-update-test.sh has it update itself. It needs Docker and takes an image already built:
#
#   .github/scripts/cortex-image-test.sh <image>
# shellcheck disable=SC2154 # what it uses without setting is cortex-image-lib.sh's
set -euo pipefail

image=${1:?usage: cortex-image-test.sh <image>}
# shellcheck source=/dev/null
source "$(dirname "$0")/cortex-image-lib.sh"
git_server=$run-git

step "Refuses half a bucket, and one it can't reach"
refuses "needs ${prefix}_BUCKET_ACCESS_KEY_ID, ${prefix}_BUCKET_SECRET_ACCESS_KEY too" -e "${prefix}_BUCKET=boards"
refuses "the server wasn't started" "${bucket[@]}" -e "${prefix}_BUCKET_SECRET_ACCESS_KEY=wrong"

step "Starts without a bucket, with a warning, and keeps its data on the volume"
new_volume plain
start
healthy
logged "WARNING: running without a bucket"
docker exec "$server" test -f /app/web/index.html || fail "it has no web app"
[ "$(docker exec "$server" sh -c 'stat -c %U /proc/1 /data/data.sqlite | sort -u')" = node ] || fail "it runs as root"
write kept
stop
start
healthy
holds kept
stop

step "Takes over a volume that belongs to root, and answers where PORT says"
new_volume root
docker run --rm -v "$volume:/data" --entrypoint sh "$image" -c 'chown root:root /data && chmod 755 /data'
start -e PORT=8080
healthy
docker exec "$server" wget -q -O /dev/null http://127.0.0.1:8080/api/health || fail "it doesn't answer on PORT"
stop

step "Copies the board to the bucket"
new_volume first
start "${bucket[@]}"
healthy
write early
sleep 3
early=$(date -u +%Y-%m-%dT%H:%M:%SZ)
sleep 3
write late
# The last write is sent as it stops.
stop
[ -n "$(docker exec "$bucket_server" find /buckets/boards/cortex -name '*.ltx')" ] || fail "nothing is in the bucket"

step "Brings it back on an empty volume, and goes on copying"
new_volume second
start "${bucket[@]}"
healthy
holds late
write later
stop
new_volume third
start "${bucket[@]}"
healthy
holds later
stop

step "Restores an earlier time by hand, as the hosting guide says, and copies that"
docker run --rm --network "$run" -v "$volume:/data" "${settings[@]}" "${bucket[@]}" "$image" \
  litestream restore -timestamp "$early" -o /data/earlier.sqlite /data/data.sqlite
docker run --rm -v "$volume:/data" --entrypoint sh "$image" -c \
  'cd /data && rm -rf data.sqlite-wal data.sqlite-shm .data.sqlite-litestream && mv data.sqlite replaced.sqlite && mv earlier.sqlite data.sqlite'
start "${bucket[@]}"
healthy
holds early
write again
stop
new_volume fourth
start "${bucket[@]}"
healthy
holds again
stop

step "Switches to a server move's copy before Litestream starts, and copies that instead"
# The copy a move left to switch to (ADR 0043): the board of the first volume, which holds "kept", over this one's.
move_id=abcdefgh12345678
docker run --rm -v "$run-plain:/from:ro" -v "$volume:/data" --entrypoint sh "$image" -c '
  set -e
  staged=/data/server-moves/$1/staged
  mkdir -p "$staged"
  for item in server.sqlite server.sqlite-wal data.sqlite data.sqlite-wal instance-id attachments boards; do
    if [ -e "/from/$item" ]; then cp -a "/from/$item" "$staged/"; fi
  done
  printf "{\"moveId\":\"%s\",\"step\":\"out\"}\n" "$1" > /data/server-move-switch.json' sh "$move_id"
start "${bucket[@]}"
healthy
logged "switched to the copy of the server move $move_id"
holds kept
docker exec "$server" test -d "/data/server-moves/$move_id/before/.data.sqlite-litestream" ||
  fail "Litestream's state of the data it replaced wasn't put aside with it"
write moved
stop
new_volume moved
start "${bucket[@]}"
healthy
holds moved
stop

step "Copies a pasted image to the bucket, and brings it back on an empty volume"
start "${bucket[@]}" "${inside[@]}"
healthy
image_id=$(api POST /api/attachments | field id)
for _ in $(seq 60); do
  copy=$(docker exec "$bucket_server" find /buckets/boards/cortex-images -name "$image_id.*" 2> /dev/null) || true
  [ -n "$copy" ] && break
  sleep 0.5
done
[ -n "$copy" ] || fail "the image isn't in the bucket"
for _ in $(seq 60); do
  database=$(api GET /api/backup | node -p 'JSON.stringify(JSON.parse(require("node:fs").readFileSync(0, "utf8")).bucket.database)')
  grep -qF '"lastCopiedAt":"' <<< "$database" && break
  sleep 0.5
done
grep -qF '"lastCopiedAt":"' <<< "$database" || fail "the server doesn't see Litestream's copy of the database: $database"
grep -qF '"error":null' <<< "$database" || fail "the database's copy has an error: $database"
stop
new_volume fifth
start "${bucket[@]}" "${inside[@]}"
healthy
[ "$(api GET "/api/attachments/$image_id")" = "the image" ] || fail "the image didn't come back"
stop

# boards: each board's name and state, one to a line
boards() {
  api GET /api/boards | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).boards.map((b) => b.name + " " + b.state).sort().join("\n")'
}

step "Copies several boards, two of them made while it runs, and brings all but the deleted one back"
several=("${bucket[@]}" "${inside[@]}" -e "${prefix}_BUCKET_PATH=several")
new_volume several
start "${several[@]}"
healthy
write first
work=$(api POST /api/boards '{"name":"Work","color":200}' | field id)
old=$(api POST /api/boards '{"name":"Old work","color":100}' | field id)
gone=$(api POST /api/boards '{"name":"Gone","color":20}' | field id)
write work "$work"
write old "$old"
write gone "$gone"
for board in "$work" "$old" "$gone"; do
  for _ in $(seq 60); do
    found=$(docker exec "$bucket_server" find "/buckets/boards/several-boards/$board" -name '*.ltx' 2> /dev/null) || true
    [ -n "$found" ] && break
    sleep 0.5
  done
  [ -n "$found" ] || fail "a board made while it runs isn't in the bucket"
done
sleep 3
before_delete=$(date -u +%Y-%m-%dT%H:%M:%SZ)
sleep 3
image_id=$(api POST "/b/$old/api/attachments" | field id)
api POST "/api/boards/$old/archive" > /dev/null
api POST "/api/boards/$gone/archive" > /dev/null
api DELETE "/api/boards/$gone" '{"name":"Gone"}' > /dev/null
for _ in $(seq 60); do
  copy=$(docker exec "$bucket_server" find "/buckets/boards/several-boards/$old/images" -name "$image_id.*" 2> /dev/null) || true
  [ -n "$copy" ] && break
  sleep 0.5
done
[ -n "$copy" ] || fail "the archived board's image isn't in the bucket"
stop
new_volume severalback
start "${several[@]}"
healthy
logged 'brought back the board "Work"'
holds first
holds work "$work"
holds old "$old"
[ "$(boards)" = "$(printf 'Main open\nOld work archived\nWork open')" ] || fail "the wrong boards came back: $(boards)"
[ "$(api GET "/b/$old/api/attachments/$image_id")" = "the image" ] || fail "the archived board's image didn't come back"
write later "$work"
stop

step "Finds one of several boards for a restore by hand"
docker run --rm --network "$run" -v "$volume:/data" "${settings[@]}" "${several[@]}" "$image" \
  litestream restore -o /data/by-hand.sqlite "/data/boards/$work/data.sqlite"
docker run --rm -v "$volume:/data" --entrypoint sh "$image" -c 'test -s /data/by-hand.sqlite' || fail "no board was restored by hand"

step "Brings a deleted board back by hand, with the list from before it was deleted"
docker run --rm --network "$run" -v "$volume:/data" "${settings[@]}" "${several[@]}" "$image" \
  litestream restore -timestamp "$before_delete" -o /data/earlier.sqlite /data/server.sqlite
docker run --rm -v "$volume:/data" --entrypoint sh "$image" -c \
  'cd /data && rm -rf server.sqlite-wal server.sqlite-shm .server.sqlite-litestream && mv earlier.sqlite server.sqlite'
start "${several[@]}"
healthy
holds gone "$gone"
[ "$(boards)" = "$(printf 'Gone open\nMain open\nOld work open\nWork open')" ] || fail "the deleted board isn't back: $(boards)"
stop

step "Doesn't start while one board's copy can't be read, and says which"
# The volume loses that board only, and its copy in the bucket is damaged.
docker run --rm -v "$volume:/data" --entrypoint sh "$image" -c "rm -rf /data/boards/$work"
docker exec "$bucket_server" sh -c "cp -a /buckets/boards/several-boards/$work /buckets/whole && \
  find /buckets/boards/several-boards/$work -name '*.ltx' -exec sh -c 'echo damaged > \"\$1\"' sh {} \;"
refuses 'a backup of the board "Work"' -v "$volume:/data" "${several[@]}"
docker exec "$bucket_server" sh -c "rm -rf /buckets/boards/several-boards/$work && mv /buckets/whole /buckets/boards/several-boards/$work"
start "${several[@]}"
healthy
holds later "$work"
stop

# copied: the files and folders the running Litestream is told of. Only those, as its config has the bucket's keys.
copied() {
  docker exec "$server" node -p '
    JSON.parse(require("node:fs").readFileSync("/tmp/litestream.yml", "utf8").replaceAll("\\x24", "$")).dbs.map((db) => db.path ?? db.dir).join(" ")'
}

step "Doesn't have Litestream wait for a first board that was deleted, and goes on copying the others"
without=("${bucket[@]}" "${inside[@]}" -e "${prefix}_BUCKET_PATH=without")
new_volume without
start "${without[@]}"
healthy
work=$(api POST /api/boards '{"name":"Work","color":200}' | field id)
[ "$(copied)" = "/data/server.sqlite /data/data.sqlite /data/boards" ] || fail "Litestream should copy the first board: $(copied)"
main=$(api GET /api/boards | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).boards.find((b) => b.name === "Main").id')
api POST "/api/boards/$main/archive" > /dev/null
api DELETE "/api/boards/$main" '{"name":"Main"}' > /dev/null
# Not with stop: Litestream ends with 1, as what it kept beside the deleted board's database went with the board.
docker stop -t 30 "$server" > /dev/null
start "${without[@]}"
healthy
[ "$(copied)" = "/data/server.sqlite /data/boards" ] || fail "Litestream shouldn't be told of the deleted first board: $(copied)"
write without-first "$work"
# It gives up on a database that isn't there after 30 seconds.
sleep 40
grep -qF "timeout waiting for db initialization" <<< "$(docker logs "$server" 2>&1)" && fail "Litestream waits for a database that isn't there"
stop
new_volume withoutback
start "${without[@]}"
healthy
holds without-first "$work"
[ "$(copied)" = "/data/server.sqlite /data/boards" ] || fail "Litestream shouldn't be told of a first board on the new volume: $(copied)"
docker exec "$server" test ! -e /data/data.sqlite || fail "the deleted first board came back"
stop

step "Brings the one board back from a bucket from before there were several"
docker exec "$bucket_server" rm -rf /buckets/boards/several-server /buckets/boards/several-boards
# It remembers what a folder had.
docker restart -t 5 "$bucket_server" > /dev/null
new_volume older
start "${several[@]}"
healthy
holds first
[ "$(boards)" = "Main open" ] || fail "an older bucket has one board: $(boards)"
stop

step "Backs up to a git server over SSH with a deploy key"
# It answers to github.com on the test's network, with a host key of its own that the server is told to know.
docker run -d --name "$git_server" --network "$run" --network-alias github.com --entrypoint sh node:24-alpine -c '
  set -e
  apk add --no-cache git openssh-server > /dev/null
  adduser -D -h /repos -s /bin/sh git && passwd -u git > /dev/null 2>&1
  ssh-keygen -q -t ed25519 -N "" -f /etc/ssh/ssh_host_ed25519_key
  git init -q --bare -b main /repos/kay/board-backup.git
  mkdir -p /repos/.ssh && touch /repos/.ssh/authorized_keys
  chown -R git:git /repos && chmod 700 /repos/.ssh && chmod 600 /repos/.ssh/authorized_keys
  exec /usr/sbin/sshd -D -e -o PasswordAuthentication=no' > /dev/null
for _ in $(seq 120); do
  docker exec "$git_server" sh -c 'nc -z 127.0.0.1 22' 2> /dev/null && break
  sleep 0.5
done
host_key=$(docker exec "$git_server" cat /etc/ssh/ssh_host_ed25519_key.pub) || fail "the git server didn't start"
new_volume sixth
start "${inside[@]}"
healthy
api POST /api/boards '{"name":"Work","color":200}' > /dev/null
made=$(api POST /api/backup/key '{"repository":"kay/board-backup"}')
found=$(api POST /api/backup/check '{}')
# GitHub's keys are pinned, so a server that only says it is GitHub gets nowhere.
grep -qF "Host key verification failed" <<< "$found" || fail "it talked to a server that isn't GitHub: $found"
docker exec "$server" sh -c 'mkdir -p /etc/ssh && echo "github.com $1" > /etc/ssh/ssh_known_hosts' sh "$host_key"
found=$(api POST /api/backup/check '{}')
[ "$(field status <<< "$found")" = key_missing ] || fail "a key nobody added should be missing: $found"
docker exec "$git_server" sh -c 'echo "$1" >> /repos/.ssh/authorized_keys' sh "$(field publicKey <<< "$made")"
found=$(api POST /api/backup/check '{}')
[ "$(field status <<< "$found")" = ready ] || fail "the key should work: $found"
# This git server doesn't say whether the repository is private, as GitHub's site would, so that has to be agreed to.
agreed=$(node -p 'JSON.stringify({ publicKey: process.argv[1], evenIf: "unknown" })' "$(field publicKey <<< "$made")")
backed_up=$(api POST /api/backup/connect "$agreed" | node -p 'JSON.stringify(JSON.parse(require("node:fs").readFileSync(0, "utf8")).status)')
[ "$(field lastError <<< "$backed_up")" = null ] || fail "the backup failed: $backed_up"
pushed=$(docker exec -u git "$git_server" git -C /repos/kay/board-backup.git ls-tree -r --name-only main)
for folder in main work; do
  grep -qF "$folder/manifest.json" <<< "$pushed" || fail "the repository has no backup of the board $folder: $pushed"
done
commits=$(docker exec -u git "$git_server" git -C /repos/kay/board-backup.git rev-list --count main)
[ "$commits" = 1 ] || fail "every board should be in one commit, not $commits"
[ "$(api GET /api/backup/boards | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).map((b) => b.name).sort().join()')" = "Main,Work" ] ||
  fail "the backup doesn't list both boards"
[ -z "$(docker exec "$server" sh -c 'ls /tmp')" ] || fail "something is left in the temp folder"
stop

cleanup
"$(dirname "$0")/cortex-image-update-test.sh" "$image"

printf '\nThe image works.\n'
