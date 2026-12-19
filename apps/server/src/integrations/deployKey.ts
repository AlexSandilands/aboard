import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import type { RunGit } from "./backup.ts";

// An SSH key made here and put into one GitHub repository as a deploy key, and git signing in with it and with nothing
// else (docs/features/cortex.md#backup-to-a-github-repository).

export interface KeyPair {
  /** The contents of the private key's file. */
  privateKey: string;
  /** The one line to paste: `ssh-ed25519 AAAA… <comment>`. */
  publicKey: string;
}

const TYPE = "ssh-ed25519";
const field = (data: string | Uint8Array) => {
  const bytes = Buffer.from(data);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
};
const uint32 = (n: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(n);
  return bytes;
};

/**
 * A new Ed25519 key. ssh takes an Ed25519 private key only in OpenSSH's own format, which Node doesn't write:
 * https://github.com/openssh/openssh-portable/blob/master/PROTOCOL.key
 */
export function createKeyPair(comment: string): KeyPair {
  const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  const publicBytes = Buffer.from(jwk.x!, "base64url");
  const seed = Buffer.from(jwk.d!, "base64url");
  const publicBlob = Buffer.concat([field(TYPE), field(publicBytes)]);
  // The same number twice, which tells ssh a wrong passphrase. There is none.
  const check = randomBytes(4);
  const secret = Buffer.concat([
    check,
    check,
    field(TYPE),
    field(publicBytes),
    field(Buffer.concat([seed, publicBytes])),
    field(comment),
  ]);
  const padding = Buffer.from(Array.from({ length: (8 - (secret.length % 8)) % 8 }, (_, i) => i + 1));
  const file = Buffer.concat([
    Buffer.from("openssh-key-v1\0"),
    field("none"),
    field("none"),
    field(""),
    uint32(1),
    field(publicBlob),
    field(Buffer.concat([secret, padding])),
  ]);
  const lines = file.toString("base64").match(/.{1,70}/g)!;
  return {
    privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines.join("\n")}\n-----END OPENSSH PRIVATE KEY-----\n`,
    publicKey: `${TYPE} ${publicBlob.toString("base64")} ${comment}`,
  };
}

/**
 * GitHub's host keys, from https://api.github.com/meta (`ssh_keys`), so a server in between can't pose as it. Their
 * fingerprints: https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints
 */
const GITHUB_HOST_KEYS = [
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
  "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=",
  "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQCj7ndNxQowgcQnjshcLrqPEiiphnt+VTTvDP6mHBL9j1aNUkY4Ue1gvwnGLVlOhGeYrnZaMgRK6+PKCUXaDbC7qtbW8gIkhL7aGCsOr/C56SJMy/BCZfxd1nWzAOxSDPgVsmerOBYfNqltV9/hWCqBywINIR+5dIg6JTJ72pcEpEjcYgXkE2YEFXV1JHnsKgbLWNlhScqb2UmyRkQyytRLtL+38TGxkxCflmO+5Z8CSSNY7GidjMIZ7Q4zMjA2n1nGrlTDkzwDCsw+wqFPGQA179cnfGWOWRVruj16z6XyvxvjJwbz0wQZ75XK5tKSb7FNyeIEs4TT4jk+S4dhPeAUC5y+bDYirYgM4GC7uEnztnZyaVWQ7B381AK4Qdrwt51ZqExKbQpTUNn+EjqoTwvqNj4kqx5QUCI0ThS/YkOxJCXmPUWZbhjpCg56i+2aB6CmK2JGhn57K5mj0MNdBXA4/WnwH6XoPWJzK5Nyu2zB3nAZp+S5hpQs+p1vN1/wsjk=",
];

/** git's commands that talk to the remote. `remote` does when it looks up the default branch. */
const TALKS = new Set(["clone", "fetch", "ls-remote", "pull", "push", "remote"]);

/** The command in git's arguments, after its own `-c name=value` options. */
const commandOf = (args: readonly string[]): string | undefined => {
  let i = 0;
  while (args[i] === "-c") i += 2;
  return args[i];
};

/**
 * A path as one word of `GIT_SSH_COMMAND`, which git runs with `sh -c` (its own on Windows): in single quotes, where `$`,
 * a backquote and `"` in a temp folder's name stay as they are.
 */
export const shellQuoted = (path: string): string => `'${path.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`;

/**
 * `run` without the machine's git settings and logins, and only over SSH. A command that talks to the remote signs in
 * with the key `privateKey` gives; without one it fails with `noKey`'s error. The key is on disk only while the command
 * runs, in the temp folder, so it never gets to the data dir or its copies.
 */
export function gitWithKey(
  run: RunGit,
  key: { privateKey: () => string | null; noKey: () => Error },
  /** How ssh is started: a test's stand-in. */
  ssh = "ssh",
): RunGit {
  const alone = {
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    // What GitHub calls the first branch of a new repository.
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "init.defaultBranch",
    GIT_CONFIG_VALUE_0: "main",
    GIT_ALLOW_PROTOCOL: "ssh",
    GIT_TERMINAL_PROMPT: "0",
  };
  return async (args, cwd) => {
    if (!TALKS.has(commandOf(args) ?? "")) return run(args, cwd, alone);
    const privateKey = key.privateKey();
    if (privateKey === null) throw key.noKey();
    // Only this user can enter a folder mkdtemp makes.
    const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-key-`));
    try {
      const keyFile = join(dir, "key");
      const hostsFile = join(dir, "known_hosts");
      writeFileSync(keyFile, privateKey, { mode: 0o600 });
      writeFileSync(hostsFile, GITHUB_HOST_KEYS.map((hostKey) => `github.com ${hostKey}\n`).join(""));
      const options = [
        "IdentitiesOnly=yes",
        "IdentityAgent=none",
        "BatchMode=yes",
        "StrictHostKeyChecking=yes",
        "UpdateHostKeys=no",
        "ConnectTimeout=20",
      ];
      return await run(args, cwd, {
        ...alone,
        GIT_SSH_COMMAND: [
          ssh,
          "-F /dev/null",
          `-i ${shellQuoted(keyFile)}`,
          `-o UserKnownHostsFile=${shellQuoted(hostsFile)}`,
          ...options.map((option) => `-o ${option}`),
        ].join(" "),
        GIT_SSH_VARIANT: "ssh",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}
