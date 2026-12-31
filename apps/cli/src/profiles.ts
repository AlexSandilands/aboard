import { join } from "node:path";
import { BRAND, brandEnv } from "@repo/contracts";
import { readPrivateJson, writePrivateJson } from "@repo/server/private-file";
import { z } from "zod";
import { CliError, usageError, type Cli } from "./cli.ts";

// The servers this computer's command line is signed in to (docs/features/cli.md#profiles): one file in a folder of its
// own, readable by the user only, as it holds the keys that no keychain took.

const Profile = z.object({
  name: z.string(),
  /** Cortex's address: an origin, without a slash at its end. */
  url: z.string(),
  /** The key's device on Cortex. Null for this computer's own Cortex, which needs no key. */
  device: z.object({ id: z.string(), name: z.string() }).nullable(),
  key: z
    .discriminatedUnion("in", [
      z.object({ in: z.literal("file"), value: z.string() }),
      z.object({ in: z.literal("keychain") }),
    ])
    .nullable(),
});
export type Profile = z.infer<typeof Profile>;

const ProfilesFile = z.object({
  /** The one commands go to. */
  current: z.string().nullable(),
  profiles: z.array(Profile),
});
export type ProfilesFile = z.infer<typeof ProfilesFile>;

/** The folder of the command line's own: never a server's data folder. */
export const cliHome = (cli: Pick<Cli, "env" | "home">): string =>
  cli.env[brandEnv("CLI_HOME")]?.trim() || join(cli.home, `.${BRAND.id}-cli`);

const pathOf = (cli: Pick<Cli, "env" | "home">) => join(cliHome(cli), "profiles.json");

export function readProfiles(cli: Pick<Cli, "env" | "home">): ProfilesFile {
  const path = pathOf(cli);
  let held: unknown;
  try {
    held = readPrivateJson(path);
  } catch (error) {
    throw new CliError(`Can't read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (held === null) return { current: null, profiles: [] };
  const read = ProfilesFile.safeParse(held);
  if (!read.success) {
    throw new CliError(
      `${path} isn't what this version writes. Update the command line, or delete the file and sign in again`,
    );
  }
  return read.data;
}

const write = (cli: Cli, file: ProfilesFile): void => writePrivateJson(pathOf(cli), file);

/** One name whatever its case, wherever names are compared: two that differ only so would be one to whoever types them. */
export const sameName = (a: string, b: string | null): boolean => a.toLowerCase() === b?.toLowerCase();

export const currentProfile = (file: ProfilesFile): Profile | null =>
  file.profiles.find((p) => sameName(p.name, file.current)) ?? null;

export function profileNamed(file: ProfilesFile, name: string): Profile {
  const found = file.profiles.find((p) => sameName(p.name, name));
  if (found) return found;
  const names = file.profiles.map((p) => p.name).join(", ");
  throw usageError(
    `There is no profile called ${name}. ${names ? `There is: ${names}` : `Sign in first, with \`login\``}`,
  );
}

export async function keyOf(cli: Cli, profile: Profile): Promise<string | null> {
  if (!profile.key || !profile.device) return null;
  if (profile.key.in === "file") return profile.key.value;
  const key = (await cli.keychain?.read(profile.device.id)) ?? null;
  if (key) return key;
  throw new CliError(
    `The key for ${profile.url} is in this computer's keychain, which didn't give it. Unlock the keychain, or sign in again with \`login\``,
    { exit: 4, code: "NOT_SIGNED_IN" },
  );
}

/**
 * Keeps a profile and makes it the current one, in place of the one with its name, which it returns: its key is the
 * caller's to end. Without a `name` it takes that of the one for the same server, or a new one. Another command may have
 * kept one while this one's sign-in was open, so what is there is read here: a name another server has by now is refused.
 */
export async function saveProfile(
  cli: Cli,
  { name, url, device, key }: { name?: string | undefined; url: string; device: Profile["device"]; key: string | null },
): Promise<{ profile: Profile; replaced: Profile | null }> {
  const inKeychain = key !== null && device !== null && ((await cli.keychain?.store(device.id, key)) ?? false);
  const file = readProfiles(cli);
  const replaced = profileFor(file, url, name);
  const profile: Profile = {
    name: name ?? replaced?.name ?? newProfileName(file, url),
    url,
    device,
    key: key === null ? null : inKeychain ? { in: "keychain" } : { in: "file", value: key },
  };
  if (replaced && replaced.url !== url) {
    await forgetKey(cli, profile);
    throw new CliError(
      `The profile ${replaced.name} is for ${replaced.url} by now, so this sign-in wasn't kept. Sign in again with another --name`,
      { code: "CONFLICT" },
    );
  }
  const { profiles } = file;
  write(cli, {
    current: profile.name,
    profiles: replaced ? profiles.map((p) => (p === replaced ? profile : p)) : [...profiles, profile],
  });
  return { profile, replaced };
}

/** The profile that signing in to `url` is for: the one called `name`, else the server's, the current one first. */
export const profileFor = (file: ProfilesFile, url: string, name: string | undefined): Profile | null =>
  (name === undefined
    ? [currentProfile(file), ...file.profiles].find((p) => p?.url === url)
    : file.profiles.find((p) => sameName(p.name, name))) ?? null;

export function switchProfile(cli: Cli, name: string): Profile {
  const file = readProfiles(cli);
  const profile = profileNamed(file, name);
  write(cli, { ...file, current: profile.name });
  return profile;
}

/** Forgets a profile and its key here. What Cortex knows of the key is the caller's to end. */
export async function removeProfile(cli: Cli, profile: Profile): Promise<void> {
  await forgetKey(cli, profile);
  const file = readProfiles(cli);
  // By more than its name: a sign-in may have put another in its place meanwhile.
  const profiles = file.profiles.filter(
    (p) => !(sameName(p.name, profile.name) && p.url === profile.url && p.device?.id === profile.device?.id),
  );
  const current = currentProfile({ ...file, profiles }) ?? (profiles.length === 1 ? profiles[0]! : null);
  write(cli, { current: file.current === null ? null : (current?.name ?? null), profiles });
}

export async function forgetKey(cli: Cli, profile: Profile): Promise<void> {
  if (profile.key?.in === "keychain" && profile.device) await cli.keychain?.remove(profile.device.id);
}

/** A name for a new profile: the first part of its host that isn't taken. */
export function newProfileName(file: ProfilesFile, url: string): string {
  const { hostname, port } = new URL(url);
  const local = isLoopback(url);
  const base = local
    ? "local"
    : (hostname.replace(/^\[|\]$/g, "").split(".")[0] ?? "").replaceAll(/[^A-Za-z0-9_-]/g, "-");
  const plain = !local && /^\d/.test(hostname) ? hostname : base || "cortex";
  const taken = (name: string) => file.profiles.some((p) => sameName(p.name, name));
  if (!taken(plain)) return plain;
  for (let n = port ? Number(port) : 2; ; n += 1) if (!taken(`${plain}-${n}`)) return `${plain}-${n}`;
}

export const isLoopback = (url: string): boolean =>
  /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/.test(new URL(url).hostname);

/** An address as it was typed, made an origin: `cortex.example.com` is https, and this computer's own http. */
export function serverUrl(typed: string): string {
  const text = typed.trim();
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    if (!/^https?:\/\//i.test(text) && isLoopback(url.origin)) url = new URL(`http://${text}`);
  } catch {
    throw usageError(`"${typed}" isn't an address. It looks like https://cortex.example.com`);
  }
  if (url.username || url.password) throw usageError("Leave the name and password out of the address");
  return url.origin;
}
