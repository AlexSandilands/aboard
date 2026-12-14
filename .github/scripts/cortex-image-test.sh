#!/usr/bin/env bash
# Runs the cloud server's image as a host would, with a throwaway volume and an S3 server beside it: what it refuses,
# a start without backups, a copy in the bucket, the board back on an empty volume, and one restored to an earlier time
# (the Cortex image workflow). It needs Docker and takes an image already built:
#
#   .github/scripts/cortex-image-test.sh <image>
set -euo pipefail

image=${1:?usage: cortex-image-test.sh <image>}
prefix=$(node -p 'require("./package.json").name.toUpperCase().replace(/[^A-Z0-9]/g, "_")')
run=cortex-image-test-$$
bucket_server=$run-s3
server=$run-server
volumes=()

cleanup() {
  docker rm -f "$server" "$bucket_server" > /dev/null 2>&1 || true
  docker volume rm -f "${volumes[@]}" > /dev/null 2>&1 || true
  docker network rm "$run" > /dev/null 2>&1 || true
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  docker logs "$server" 2>&1 | tail -40 >&2 || true
  exit 1
}

step() {
  printf '\n== %s\n' "$*"
}

new_volume() {
  volume=$run-$1
  volumes+=("$volume")
  docker volume create "$volume" > /dev/null
}

# What sign-in needs to start. Nobody signs in here, so the keys don't have to be real.
settings=(
  -e "${prefix}_WORKOS_API_KEY=sk_test" -e "${prefix}_WORKOS_CLIENT_ID=client_test"
  -e "${prefix}_WORKOS_REDIRECT_URL=https://board.example.com/auth/callback"
  -e "${prefix}_COOKIE_SECRET=a-secret-that-only-this-test-uses" -e "${prefix}_OWNER_EMAIL=owner@example.com"
  -e "${prefix}_PROXY=caddy"
)
bucket=(
  -e "${prefix}_BUCKET=boards" -e "${prefix}_BUCKET_ENDPOINT=http://$bucket_server:8080"
  -e "${prefix}_BUCKET_ACCESS_KEY_ID=key" -e "${prefix}_BUCKET_SECRET_ACCESS_KEY=se\$cret"
)

# start <more docker arguments...>
start() {
  docker rm -f "$server" > /dev/null 2>&1 || true
  docker run -d --name "$server" --network "$run" -v "$volume:/data" "${settings[@]}" "$@" "$image" > /dev/null
}

healthy() {
  for _ in $(seq 60); do
    [ "$(docker inspect -f '{{.State.Running}}' "$server")" = true ] || fail "the server stopped"
    docker exec "$server" node /app/entrypoint.mjs health && return
    sleep 0.5
  done
  fail "the server never answered"
}

# stop, checking that it ended by itself and not by Docker's kill
stop() {
  docker stop -t 30 "$server" > /dev/null
  local code
  code=$(docker inspect -f '{{.State.ExitCode}}' "$server")
  [ "$code" = 0 ] || fail "it stopped with $code"
}

# sql <statement>: runs it on the board's database, as the server's user. Litestream locks the database for a moment
# as it copies, so this waits for that as long as the server does (busy_timeout in apps/server/src/db/database.ts).
sql() {
  docker exec -u node "$server" node -e '
    const db = new (require("node:sqlite").DatabaseSync)("/data/data.sqlite", { timeout: 5000 });
    console.log(JSON.stringify(db.prepare(process.argv[1]).all()));' "$1"
}

write() {
  sql "INSERT INTO settings (key, value_json) VALUES ('image-test', '\"$1\"') ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json" > /dev/null
}

holds() {
  local found
  found=$(sql "SELECT value_json FROM settings WHERE key = 'image-test'")
  grep -qF "$1" <<< "$found" || fail "the board should hold \"$1\", and has $found"
}

logged() {
  # Not through a pipe to grep -q, which would end docker logs early.
  grep -qF -- "$1" <<< "$(docker logs "$server" 2>&1)" || fail "it didn't log: $1"
}

# refuses <text it must log> <docker arguments...>
refuses() {
  local want=$1 out
  shift
  out=$(docker run --rm --network "$run" "${settings[@]}" "$@" "$image" 2>&1) && fail "it started, and should have refused: $want"
  grep -qF -- "$want" <<< "$out" || fail "the refusal doesn't say \"$want\": $out"
}

docker network create "$run" > /dev/null
docker run -d --name "$bucket_server" --network "$run" --entrypoint sh rclone/rclone:1 \
  -c "mkdir -p /buckets/boards && exec rclone serve s3 --addr :8080 --auth-key 'key,se\$cret' /buckets" > /dev/null

step "Refuses half a bucket, and one it can't reach"
refuses "needs ${prefix}_BUCKET_ACCESS_KEY_ID, ${prefix}_BUCKET_SECRET_ACCESS_KEY too" -e "${prefix}_BUCKET=boards"
refuses "the server wasn't started" "${bucket[@]}" -e "${prefix}_BUCKET_SECRET_ACCESS_KEY=wrong"

step "Starts without a bucket, with a warning, and keeps its data on the volume"
new_volume plain
start
healthy
logged "WARNING: running without backups"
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

printf '\nThe image works.\n'
