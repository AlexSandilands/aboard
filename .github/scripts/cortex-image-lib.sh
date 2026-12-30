# shellcheck shell=bash disable=SC2034,SC2154 # used by, and set by, the tests that source it
# What the tests of the cloud server's image share (cortex-image-test.sh, cortex-image-update-test.sh): containers and volumes
# with a name of the test's own, all removed as it ends, and what is asked of the server in them. Sourced with `image` set.

prefix=$(node -p 'require("./package.json").name.toUpperCase().replace(/[^A-Z0-9]/g, "_")')
run=cortex-image-test-$$
bucket_server=$run-s3
server=$run-server

cleanup() {
  docker ps -aq --filter "name=^$run-" | xargs -r docker rm -f > /dev/null 2>&1 || true
  docker volume ls -q --filter "name=^$run-" | xargs -r docker volume rm -f > /dev/null 2>&1 || true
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

# Answers only inside its own container, which is what lets the stand-in sign-in be used: see api below.
inside=(-e "${prefix}_SIGN_IN=stand-in" -e "${prefix}_BIND=loopback" -e "${prefix}_PROXY=")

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

# sql <statement> [board id]: runs it on the first board's database, or on that one's, as the server's user. Litestream locks the database for a moment
# as it copies, so this waits for that as long as the server does (busy_timeout in apps/server/src/db/database.ts).
sql() {
  docker exec -u node "$server" node -e '
    const db = new (require("node:sqlite").DatabaseSync)(process.argv[2], { timeout: 5000 });
    console.log(JSON.stringify(db.prepare(process.argv[1]).all()));' "$1" "/data/${2:+boards/$2/}data.sqlite"
}

# write <text> [board id], and holds <text> [board id] to look for it
write() {
  sql "INSERT INTO settings (key, value_json) VALUES ('image-test', '\"$1\"') ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json" ${2:+"$2"} > /dev/null
}

holds() {
  local found
  found=$(sql "SELECT value_json FROM settings WHERE key = 'image-test'" ${2:+"$2"})
  grep -qF "$1" <<< "$found" || fail "the board should hold \"$1\", and has $found"
}

# api <method> <path> [JSON]: the answer to the owner, signed in from inside the container. A board's /api/attachments
# is sent the smallest PNG instead of JSON. Needs a server started with "${inside[@]}". It is one browser for as long as
# the container lives, as its cookies are kept in node's home: only the first to sign in can manage Cortex by itself.
api() {
  docker exec -u node "$server" node -e '
    const [method, path, json] = process.argv.slice(1);
    const origin = "http://127.0.0.1:4319";
    const { existsSync, readFileSync, writeFileSync } = require("node:fs");
    const jar = "/home/node/image-test-cookies.json";
    const cookies = new Map(existsSync(jar) ? JSON.parse(readFileSync(jar, "utf8")) : []);
    const ask = async (path, init = {}) => {
      const cookie = [...cookies].map((pair) => pair.join("=")).join("; ");
      const res = await fetch(new URL(path, origin), { redirect: "manual", ...init, headers: { cookie, ...init.headers } });
      for (const set of res.headers.getSetCookie()) {
        const [, name, value] = /^([^=]+)=([^;]*)/.exec(set);
        cookies.set(name, value);
      }
      return res;
    };
    (async () => {
      if (cookies.size === 0) {
        const page = (await ask("/auth/sign-in")).headers.get("location");
        const owner = /href="([^"]+code=owner[^"]+)"/.exec(await (await ask(page)).text())[1];
        await ask(owner.replaceAll("&#38;", "&"));
        writeFileSync(jar, JSON.stringify([...cookies]));
      }
      const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
      const image = method === "POST" && path.endsWith("/api/attachments");
      const res = await ask(path, {
        method,
        headers: { origin, "content-type": image ? "image/png" : "application/json" },
        body: image ? png : json,
      });
      const body = Buffer.from(await res.arrayBuffer());
      if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${body}`);
      const same = body.equals(png);
      console.log(same ? "the image" : String(body));
    })().catch((error) => { console.error(error.message); process.exit(1); });' "$@"
}

# field <name>: that field of the JSON on stdin
field() {
  node -p 'String(JSON.parse(require("node:fs").readFileSync(0, "utf8"))[process.argv[1]])' "$1"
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
