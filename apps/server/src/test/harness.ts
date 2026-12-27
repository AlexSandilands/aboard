import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../app.ts";
import { createContext } from "../context.ts";
import { BRAND, type BoardEvent } from "@repo/contracts";
import { GhError } from "../integrations/git/gh.ts";
import type { SessionDirs } from "../integrations/agents/agentSessions.ts";
import type { IntegrationOverrides } from "../integrations/deps.ts";
import type { Config } from "../config.ts";
import type { SignInConfig } from "../signInConfig.ts";
import { TEST_SIGN_IN } from "./serverConfig.ts";
import type { ClientMetadataReader } from "../integrations/signIn/clientMetadata.ts";
import type { CortexLink } from "../fleet/runner/cortexLink.ts";
import { createSessionSharingFile } from "../fleet/runner/sessionSharing.ts";
import type { RunnerScope } from "../fleet/runner/types.ts";

/** In-memory server context + app for tests. `events` collects everything published on the bus. */
/** Nothing in a test may reach `gh`, GitHub or Claude Code; a GitHub import started by a route fails at once instead. */
const NO_PROCESSES: IntegrationOverrides = {
  runGh: () => Promise.reject(new GhError("gh is not available in tests", false)),
  runAgent: () => Promise.reject(new Error("Claude Code is not available in tests")),
  runShell: () => Promise.reject(new Error("Shell commands don't run in tests")),
  runScript: () => Promise.reject(new Error("Scripts don't run in tests")),
  listMcpServers: () => Promise.resolve([]),
  // A runner asks `tailscale` what it is called, for a server move to it.
  tailnetName: () => Promise.resolve(null),
  listUserMcpServers: () => Promise.resolve(null),
  bucketFetch: () => Promise.reject(new Error("The network isn't reachable in tests")),
  backupFetch: () => Promise.reject(new Error("The network isn't reachable in tests")),
  updateFetch: () => Promise.reject(new Error("The network isn't reachable in tests")),
  modelPricesFetch: () => Promise.reject(new Error("The network isn't reachable in tests")),
  providerLimitProbes: { resolve: () => null },
  // A runner's providers report (on connect, with pollers on) finds no CLI.
  providerProbes: { resolve: () => null },
  agentModelProbes: { resolve: () => null },
  // Startup doesn't scan (and remove from) the developer's real temp folder.
  acpTempDir: null,
  // A runner asked to start a session by itself finds neither tmux nor a CLI.
  detachedSessions: {
    platform: "linux",
    run: () => Promise.resolve({ code: 127, stdout: "", stderr: "Processes don't start in tests" }),
  },
};

/** A runner's readiness check that ran and found nothing it could tell: every item unknown. */
const NO_READINESS = {
  run: () => Promise.resolve({ code: 0, stdout: "checked\n", stderr: "" }),
  // A fix runs its command in the login shell: one that can't install anything.
  shell: "/bin/false",
};

/** A runner that can't tell what sort of computer it is on, so no test depends on the developer's. */
const NO_KIND = { platform: "freebsd" } satisfies NonNullable<IntegrationOverrides["runnerHost"]>["kind"];

/**
 * A runner's login checks find none of the CLIs, so each reads `missing` and nothing starts. The real ones run
 * `gh auth status` and `ssh -T git@github.com`, which spent the account's GitHub rate limit and made the tests depend
 * on the developer's own logins.
 */
const NO_LOGINS = { find: () => null } satisfies NonNullable<IntegrationOverrides["runnerHost"]>["logins"];

/**
 * The defaults with a test's own overrides on top. `runnerHost` merges key by key, so a test that sets
 * `runnerHost.update` still gets the fake logins. For a test that starts a whole server.
 */
export function withoutProcesses(integrations: IntegrationOverrides = {}): IntegrationOverrides {
  return {
    ...NO_PROCESSES,
    ...integrations,
    runnerHost: {
      readiness: NO_READINESS,
      kind: NO_KIND,
      ...integrations.runnerHost,
      logins: { ...NO_LOGINS, ...integrations.runnerHost?.logins },
    },
  };
}

/** A cloud server's sign-in in tests: the stand-in, at the address the harness asks for. */
export { TEST_SIGN_IN } from "./serverConfig.ts";

export function createTestHarness(
  overrides: {
    webPort?: number;
    token?: string;
    /** Where T3 Code's runtime file is looked for: a temp folder, so a test decides whether T3 is running. */
    t3Home?: string;
    sessionDirs?: SessionDirs;
    /** The user's home folder, where global skills are found. */
    userHome?: string;
    harnessHomes?: Config["harnessHomes"];
    worktreesDir?: string;
    /** A file instead of memory, for a test that restarts the server; close `db` before its folder goes. */
    dbPath?: string;
    attachmentsDir?: string;
    /** Registers the sandbox's /api/demo routes. */
    demo?: boolean;
    /** Lets `integrations.start()` start the timers, for a test of what it schedules. */
    pollers?: boolean;
    integrations?: IntegrationOverrides;
    /** This board's id; a fresh one when unset. */
    instanceId?: string;
    /** `runner` builds the app a machine runs, with the machine API; a Cortex unless set. */
    role?: Config["role"];
    bind?: Config["bind"];
    /** A cloud server's sign-in, instead of the stand-in. */
    signIn?: SignInConfig;
    /**
     * With `local` sign-in: this computer's runner is on (`OWN_COMPUTER` in test/serverConfig.ts), so its `gh` is the
     * server's too (ADR 0049). Only the config says so: no runner starts.
     */
    localRunner?: Config["localRunner"];
    /** Reads an app's metadata document instead of fetching it. */
    readClientMetadata?: ClientMetadataReader;
    proxy?: Config["proxy"];
    /** A cloud server's bucket; give `integrations.bucketFetch` with it. */
    bucket?: Config["bucket"];
    /** Where release files are: with it, a board from source (version 0.0.0) can install and update machines. */
    releaseUrl?: string;
    /** A runner's link to the Cortex it works for (test/machineSocket.ts): it then keeps no copies of tasks (ADR 0042). */
    cortex?: () => CortexLink | null;
  } = {},
) {
  const { integrations, readClientMetadata, cortex, role = "cortex", ...config } = overrides;
  // As a runner's first store has it (fleet/runner/stores.ts), with this one store only.
  const scope: RunnerScope | undefined = cortex
    ? {
        boardId: null,
        workInFlight: () => ctx.integrations.runnerHost.workInFlight(),
        inFlight: () => ctx.integrations.runnerHost.inFlight(),
        machine: null,
        stores: () => [{ boardId: null, services: ctx.services, seen: ctx.integrations.runnerHost.seenAgents }],
        dropStore: async () => null,
        cortex,
        sessionSharing: createSessionSharingFile(mkdtempSync(join(tmpdir(), `${BRAND.id}-test-runner-`))),
      }
    : undefined;
  const ctx = createContext(
    {
      dbPath: ":memory:",
      port: 4317,
      webPort: 5317,
      token: null,
      t3Home: "/nonexistent",
      pollers: false,
      userHome: "/nonexistent",
      sessionDirs: {
        claudeDir: "/nonexistent/.claude",
        copilotDir: "/nonexistent/.copilot",
        antigravityDir: "/nonexistent/.gemini/antigravity-cli",
        antigravityAppDir: "/nonexistent/.gemini/antigravity",
        codexHome: "/nonexistent/.codex",
      },
      // An in-memory database has no folder to put worktrees next to.
      worktreesDir: join(tmpdir(), `${BRAND.id}-test-worktrees`),
      attachmentsDir: mkdtempSync(join(tmpdir(), `${BRAND.id}-test-attachments-`)),
      role,
      ...(role === "cortex" ? { signIn: TEST_SIGN_IN } : {}),
      ...config,
    },
    withoutProcesses(integrations),
    undefined,
    scope,
  );
  if (readClientMetadata) ctx.readClientMetadata = readClientMetadata;
  const app = createApp(ctx);
  const events: BoardEvent[] = [];
  ctx.bus.subscribe((e) => events.push(e));
  // On a cloud server `request` is an app the owner added, unless the test sends credentials of its own or none.
  const credential = role === "cortex" ? ctx.services.devices.add({ kind: "client", name: "tests" }).token : null;
  const request = (path: string, init?: RequestInit & { json?: unknown }) => {
    const { json, ...rest } = init ?? {};
    const headers = new Headers(rest.headers);
    if (!headers.has("host")) headers.set("host", "127.0.0.1:4317");
    if (credential && !headers.has("authorization")) headers.set("authorization", `Bearer ${credential}`);
    if (json !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
    return app.request(path, {
      ...rest,
      headers,
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
  };
  return { ...ctx, app, events, request, credential };
}
