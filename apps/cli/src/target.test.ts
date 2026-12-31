import { BRAND, brandEnv, T3_THREAD_ENV_VAR } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { Cli } from "./cli.ts";
import { readProfiles, removeProfile, saveProfile } from "./profiles.ts";
import { findTarget } from "./target.ts";
import { memoryKeychain, removeHomes, testCli } from "./testCli.ts";

afterEach(removeHomes);

const CLOUD = "https://cortex.example.com";
const [CORTEX, RUNNER] = ["http://127.0.0.1:4001", "http://127.0.0.1:4002"];

/** A computer where these servers answer. */
function computer(roles: Record<string, "cortex" | "runner">, own: Partial<Cli> = {}) {
  const said: string[] = [];
  const { cli } = testCli({
    localCortex: CORTEX,
    localRunner: RUNNER,
    say: (text) => void said.push(text),
    fetch: async (input) => {
      const role = roles[new URL(input).origin];
      if (!role) throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
      return Response.json({ ok: true, id: BRAND.id, version: BRAND.version, role });
    },
    ...own,
  });
  const signIn = () =>
    saveProfile(cli, { name: "cloud", url: CLOUD, device: { id: "d1", name: "laptop" }, key: "the key" });
  return { cli, said, signIn };
}

it("forgets only the profile it was asked to, not one that took its place meanwhile", async () => {
  const keychain = memoryKeychain();
  const { cli } = testCli({ keychain });
  const signIn = (id: string) =>
    saveProfile(cli, { name: "cloud", url: CLOUD, device: { id, name: "laptop" }, key: id });
  const { profile } = await signIn("d1");
  const remove = keychain.remove.bind(keychain);
  // The keychain asks its user, who signs in again in another terminal.
  keychain.remove = async (account) => {
    await signIn("d2");
    await remove(account);
  };
  await removeProfile(cli, profile);
  expect(readProfiles(cli)).toMatchObject({ current: "cloud", profiles: [{ device: { id: "d2" } }] });
  expect([...keychain.held.keys()]).toEqual(["d2"]);
});

describe("where a command goes", () => {
  it("is where the user signed in, before this computer's Cortex", async () => {
    const { cli, signIn } = computer({ [CORTEX]: "cortex", [RUNNER]: "runner" });
    expect(await findTarget(cli)).toMatchObject({ url: CORTEX, key: null, agent: null });
    await signIn();
    expect(await findTarget(cli)).toMatchObject({ url: CLOUD, key: "the key", agent: null });
    expect(await findTarget(cli, { server: CORTEX })).toMatchObject({ url: CORTEX, key: null, via: "cortex" });
  });

  it("is this computer's runner for an agent, and the key with an agent's rights without one", async () => {
    const env = { [T3_THREAD_ENV_VAR]: "t1" };
    const withRunner = computer({ [RUNNER]: "runner" });
    Object.assign(withRunner.cli.env, env);
    await withRunner.signIn();
    expect(await findTarget(withRunner.cli)).toMatchObject({ url: RUNNER, key: null, via: "runner", agent: "t3-code" });

    const without = computer({});
    Object.assign(without.cli.env, env);
    await without.signIn();
    expect(await findTarget(without.cli)).toMatchObject({ url: CLOUD, key: "the key", agent: "t3-code" });
    // Naming the server, or a profile, takes nothing of that away.
    expect(await findTarget(without.cli, { profile: "cloud" })).toMatchObject({ agent: "t3-code" });
    expect(await findTarget(without.cli, { server: CLOUD })).toMatchObject({ agent: "t3-code" });
  });

  it("is the runner for a user who isn't signed in, who is told what that means", async () => {
    const { cli, said } = computer({ [RUNNER]: "runner" });
    expect(await findTarget(cli)).toMatchObject({ via: "runner", agent: "terminal" });
    expect(said.join()).toContain("an agent's rights");
  });

  it("sends the environment's key only to the environment's server", async () => {
    const { cli } = computer({});
    Object.assign(cli.env, { [brandEnv("SERVER")]: `${CLOUD}/`, [brandEnv("KEY")]: "script key" });
    expect(await findTarget(cli)).toMatchObject({ url: CLOUD, key: "script key" });
    await expect(findTarget(cli, { server: "https://other.example.com" })).rejects.toThrow("isn't signed in");
    delete cli.env[brandEnv("SERVER")];
    await expect(findTarget(cli)).rejects.toThrow(brandEnv("SERVER"));
  });
});
