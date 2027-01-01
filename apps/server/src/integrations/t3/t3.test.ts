import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  CreateProjectInput,
  LinkInput,
  Project,
  StartT3ThreadInput,
  T3Access,
  TaskAttachment,
  TaskLink,
  TaskSummary,
} from "@repo/contracts";
import { BRAND, CLOUD_MCP_NAME, normalizeWorkspaceKey, onBoardServer } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "../../bus.ts";
import type { TakenBoardName } from "../agents/userMcp.ts";
import type { LinkSnapshot } from "../../services/types.ts";
import { AppError } from "../../errors.ts";
import { fakeSocket, success, type SentFrame } from "../../test/fakeT3Socket.ts";
import { createT3Integration, ShellThread, type FetchFn, type T3Services, type ThreadLink } from "./t3.ts";
import { defaultSettings } from "../../test/fixtures.ts";

const ENV_ID = "19032d81-04ac-423c-a5b0-f71db3f71200";
const ORIGIN = "http://127.0.0.1:3773";
/** A thread id as T3's "Copy thread ID" gives it. */
const COPIED_ID = "bca46358-2812-4417-93f7-e151c0f96292";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeT3Home(
  opts: { runtime?: boolean; projects?: Array<[string, string, string, string | null, string | null]> } = {},
) {
  const home = mkdtempSync(join(tmpdir(), `${BRAND.id}-t3home-`));
  tempDirs.push(home);
  mkdirSync(join(home, "userdata"));
  if (opts.runtime !== false) {
    writeFileSync(
      join(home, "userdata", "server-runtime.json"),
      JSON.stringify({
        version: 1,
        pid: 1,
        host: "127.0.0.1",
        port: 3773,
        origin: ORIGIN,
        startedAt: "2026-10-12T22:36:33.817Z",
      }),
    );
  }
  if (opts.projects) {
    const db = new DatabaseSync(join(home, "userdata", "statev2.sqlite"));
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(`CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_root TEXT NOT NULL,
      scripts_json TEXT NOT NULL DEFAULT '[]', project_icon_json TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT)`);
    const insert = db.prepare(
      "INSERT INTO projection_projects (project_id, title, workspace_root, project_icon_json, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    opts.projects.forEach(([id, title, root, icon, deletedAt], i) =>
      insert.run(id, title, root, icon, `2026-01-0${i + 1}T00:00:00Z`, "2026-01-01T00:00:00Z", deletedAt),
    );
    // Leave the connection open so the -wal file holds the rows, like a live T3 server.
    openDbs.push(db);
  }
  return home;
}
const openDbs: DatabaseSync[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const thread = (overrides: Partial<ShellThread> & { id: string }): ShellThread =>
  ShellThread.parse({
    projectId: "p1",
    title: `Thread ${overrides.id}`,
    status: "completed",
    latestRunId: "run-1",
    activeProviderThreadId: "pt-1",
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    ...overrides,
  });

// ── Integration with fake services ────────────────────────────────────────

function threadLink(id: string, threadId: string, environmentId = ENV_ID): TaskLink {
  return {
    id,
    taskId: "task",
    kind: "t3_thread",
    url: `t3code://threads/${environmentId}/${threadId}`,
    label: null,
    syncedAt: null,
    createdAt: "2026-01-01T00:00:00Z",
    ref: { environmentId, threadId },
    snapshot: null,
  };
}

/** An image pasted into a launch dialog, as the attachments service resolves it. */
type FakeImage = TaskAttachment & { path: string };

function fakeServices(
  opts: {
    token?: string | null;
    links?: TaskLink[];
    projects?: Project[];
    images?: FakeImage[];
    taskStatus?: TaskSummary["status"];
  } = {},
) {
  const snapshots = new Map<string, LinkSnapshot | null>();
  const claimed: Array<{ taskId: string; ids: readonly string[] }> = [];
  const projects = [...(opts.projects ?? [])];
  const added: Array<{ taskId: string; input: LinkInput; actor: string; role?: "followup" }> = [];
  let token = opts.token ?? null;
  let access: T3Access = null;
  const services: T3Services = {
    links: {
      listByKind: (kind) => (opts.links ?? []).filter((l) => l.kind === kind),
      setSnapshot: (id, snapshot) => void snapshots.set(id, snapshot),
      readStamp: () => new Date().toISOString(),
      add: (taskId, input, actor, linkOpts) => {
        added.push({ taskId, input, actor, ...(linkOpts?.role ? { role: linkOpts.role } : {}) });
        return threadLink("l-new", input.t3Thread!.threadId, input.t3Thread!.environmentId);
      },
    },
    settings: {
      get: () => ({ ...defaultSettings, t3TokenSet: Boolean(token) }),
      t3Token: () => token,
      update: (input) => {
        if (input.t3Token !== undefined && input.t3Token !== token) {
          token = input.t3Token;
          access = null;
        }
        return { ...defaultSettings, t3TokenSet: Boolean(token) };
      },
      t3Access: () => access,
      setT3Access: (next) => void (access = next),
    },
    tasks: {
      summary: (id) =>
        ({
          id,
          number: 9,
          title: "Hand off",
          projectId: projects[0]?.id ?? "none",
          status: opts.taskStatus ?? "in_progress",
        }) as TaskSummary,
    },
    attachments: {
      forLaunch: (ids, taskId) =>
        ids.map((id) => {
          const image = opts.images?.find((i) => i.id === id);
          if (!image || (image.taskId !== null && image.taskId !== taskId)) throw new AppError("VALIDATION", "gone");
          return image;
        }),
      claimIds: (taskId, ids) => {
        claimed.push({ taskId, ids });
        return [];
      },
    },
    projects: {
      get: (id) => projects.find((p) => p.id === id)!,
      list: () => projects,
      create: (input: CreateProjectInput) => {
        const key = input.workspaceRoot ? normalizeWorkspaceKey(input.workspaceRoot) : null;
        if (key && projects.some((p) => p.workspaceKey === key)) throw new AppError("CONFLICT", "exists");
        const project: Project = {
          id: `proj-${projects.length + 1}`,
          title: input.title ?? "untitled",
          workspaceRoot: input.workspaceRoot ?? null,
          workspaceKey: key,
          repository: null,
          icon: input.icon ?? null,
          t3ProjectId: input.t3ProjectId ?? null,
          reviewSkill: null,
          reviewModel: null,
          planSkill: null,
          position: "a0",
          collapsed: false,
          archivedAt: null,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        };
        projects.push(project);
        return project;
      },
    },
  };
  return { services, snapshots, projects, added, claimed };
}

const SHELL_FIXTURE = {
  schemaVersion: 1,
  snapshotSequence: 42,
  projects: [
    {
      id: "t3-p1",
      title: "Acme",
      workspaceRoot: "C:\\Code\\acme",
      defaultModelSelection: null,
      projectIcon: { kind: "lucide", name: "kanban", color: "violet" },
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "t3-p2",
      title: "T3 Code",
      workspaceRoot: "C:/Code/t3code",
      defaultModelSelection: null,
      projectIcon: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  threads: [
    {
      ...thread({ id: "th-run", status: "running", title: "Build integrations" }),
      archivedAt: null,
      deletedAt: null,
      itemCount: 3,
    },
    { ...thread({ id: "th-ask", status: "running", pendingRuntimeRequest: { kind: "user_input" } }), archivedAt: null },
    {
      ...thread({ id: "th-wt", projectId: "t3-p1" }),
      worktreePath: "C:/Users/me/.t3/worktrees/acme/t3-1",
      branch: "t3/feature",
      updatedAt: "2026-03-01T00:00:00.000Z",
      archivedAt: null,
    },
    { ...thread({ id: COPIED_ID }), archivedAt: null },
  ],
  archivedThreads: [
    { ...thread({ id: "th-old", status: "completed", title: "Old" }), archivedAt: "2026-02-01T00:00:00.000Z" },
    { ...thread({ id: "thread:project:p1:old" }), archivedAt: "2026-02-01T00:00:00.000Z" },
  ],
};

function t3Fetch(
  opts: {
    shellStatus?: number;
    onShell?: (init: RequestInit | undefined) => void;
    exchange?: { status: number; body: unknown };
    onExchange?: (init: RequestInit | undefined) => void;
  } = {},
): FetchFn {
  return async (url, init) => {
    if (url.endsWith("/oauth/token")) {
      opts.onExchange?.(init);
      const exchange = opts.exchange ?? {
        status: 200,
        body: {
          access_token: "fresh",
          issued_token_type: "x",
          token_type: "Bearer",
          expires_in: 60,
          scope: "orchestration:read orchestration:operate",
        },
      };
      return json(exchange.body, exchange.status);
    }
    if (url.endsWith("/api/auth/websocket-ticket")) return json({ ticket: "tick", expiresAt: "x" });
    if (url.endsWith("/.well-known/t3/environment")) return json({ environmentId: ENV_ID, label: "MY-PC" });
    if (url.endsWith("/api/orchestration/shell")) {
      opts.onShell?.(init);
      return opts.shellStatus && opts.shellStatus !== 200
        ? json({ _tag: "EnvironmentAuthInvalidError" }, opts.shellStatus)
        : json(SHELL_FIXTURE);
    }
    return json({}, 404);
  };
}

// Built at runtime so the source holds no pairing-code-shaped literal for secret scanners to flag.
const CODE = "ABCD".repeat(3);

describe("T3 connect", () => {
  const LINK = `t3code://app/pair#token=${CODE}`;

  it("exchanges a pairing link for a token with only the board's scopes, saves it and checks it", async () => {
    const { services } = fakeServices();
    let form = new URLSearchParams();
    let shellAuth: string | undefined;
    const t3 = createT3Integration({
      t3Home: makeT3Home(),
      bus: new EventBus(),
      services: () => services,
      fetch: t3Fetch({
        onExchange: (init) => void (form = new URLSearchParams(init?.body as string)),
        onShell: (init) => void (shellAuth = (init?.headers as Record<string, string> | undefined)?.authorization),
      }),
    });
    const result = await t3.connect(LINK);
    expect(Object.fromEntries(form)).toMatchObject({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: CODE,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      scope: "orchestration:read orchestration:operate",
      client_label: BRAND.name,
    });
    expect(services.settings.t3Token()).toBe("fresh");
    expect(shellAuth).toBe("Bearer fresh");
    expect(result.settings.t3TokenSet).toBe(true);
    expect(result.t3.liveStatus).toBe("ok");
    expect(services.settings.t3Access()).toBe("operate");
  });

  it.each([
    [
      401,
      { code: "auth_invalid" },
      /expired, was already used or was made for another computer.*pick this computer there/,
    ],
    [400, { code: "invalid_request", reason: "scope_not_granted" }, /View environment/],
    [500, {}, /HTTP 500/],
  ])("keeps the current token when T3 answers %i", async (status, body, message) => {
    const { services } = fakeServices({ token: "old" });
    const t3 = createT3Integration({
      t3Home: makeT3Home(),
      bus: new EventBus(),
      services: () => services,
      fetch: t3Fetch({ exchange: { status, body } }),
    });
    await expect(t3.connect(LINK)).rejects.toThrow(message);
    expect(services.settings.t3Token()).toBe("old");
  });

  it("rejects a link that carries something other than a pairing code", async () => {
    const { services } = fakeServices();
    const t3 = createT3Integration({
      t3Home: makeT3Home(),
      bus: new EventBus(),
      services: () => services,
      fetch: t3Fetch(),
    });
    await expect(t3.connect("https://example.com/#token=nope")).rejects.toThrow("isn't a T3 pairing link");
  });
});

const SERVER_CONFIG = {
  providers: [
    {
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      status: "ready",
      models: [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, isDefault: true }],
    },
  ],
  settings: { favorites: [], defaultModelSelection: null, defaultRuntimeMode: "full-access" },
};

const LAUNCH: StartT3ThreadInput = {
  prompt: "Let us work on #9",
  modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [] },
  runtimeMode: "full-access",
  workspace: { mode: "new_worktree", baseRef: "main", startFromOrigin: true },
};

describe("T3 thread launch", () => {
  const acme: Project = {
    id: "proj-acme",
    title: "Acme",
    workspaceRoot: "c:/code/acme",
    workspaceKey: normalizeWorkspaceKey("c:/code/acme"),
    repository: null,
    icon: null,
    t3ProjectId: null,
    reviewSkill: null,
    reviewModel: null,
    planSkill: null,
    position: "a0",
    collapsed: false,
    archivedAt: null,
    createdAt: "",
    updatedAt: "",
  };

  const setup = (
    reply: (frame: SentFrame) => unknown,
    token: string | null = "tok",
    fetch: FetchFn = t3Fetch(),
    images: FakeImage[] = [],
    taskStatus?: TaskSummary["status"],
  ) => {
    const fake = fakeServices({ token, projects: [acme], images, ...(taskStatus ? { taskStatus } : {}) });
    const socket = fakeSocket(reply);
    const t3 = createT3Integration({
      t3Home: makeT3Home(),
      bus: new EventBus(),
      services: () => fake.services,
      fetch,
      openSocket: socket.open,
    });
    return { ...fake, socket, t3 };
  };

  describe("a project T3 Code has no project for by id or folder", () => {
    const elsewhere: Project = {
      ...acme,
      workspaceRoot: "/srv/acme",
      workspaceKey: normalizeWorkspaceKey("/srv/acme"),
      repository: null,
    };
    const launchWith = (
      project: Project,
      findProject?: (p: Project) => Promise<{ id: string } | null>,
      openFolder?: (folder: string) => Promise<void>,
    ) => {
      const boardName = vi.fn<() => Promise<{ name: null; taken: null }>>(async () => ({ name: null, taken: null }));
      const fake = fakeServices({ token: "tok", projects: [project] });
      const socket = fakeSocket((frame) =>
        frame.tag === "server.getConfig"
          ? success(frame.id, SERVER_CONFIG)
          : success(frame.id, { isRepo: true, refs: [] }),
      );
      const found = vi.fn<(p: Project) => Promise<{ id: string } | null>>(findProject ?? (async () => null));
      const t3 = createT3Integration({
        t3Home: makeT3Home(),
        bus: new EventBus(),
        services: () => fake.services,
        fetch: t3Fetch(),
        openSocket: socket.open,
        findProject: async (p, projects) => {
          const hit = await found(p);
          return hit ? (projects.find((t) => t.id === hit.id) ?? null) : null;
        },
        missingProject: (p) =>
          p.t3ProjectId
            ? `${p.title}'s project in T3 Code here was removed; add it again`
            : `${p.title} isn't a project in T3 Code here yet; add it`,
        boardName,
        ...(openFolder ? { openFolder } : {}),
      });
      return { t3, found, boardName };
    };

    it("starts in the project the runner matches by repository", async () => {
      const { t3, found } = launchWith(elsewhere, async () => ({ id: "t3-p1" }));
      expect((await t3.launchOptions("task-1")).t3ProjectId).toBe("t3-p1");
      expect(found).toHaveBeenCalledOnce();
    });

    it("is refused when the project's own folder doesn't open, however it was found, before anything reads it", async () => {
      const asked: string[] = [];
      const openFolder = (folder: string) => {
        asked.push(folder);
        return Promise.reject(new Error(`${folder} didn't open`));
      };
      const matched = launchWith(elsewhere, async () => ({ id: "t3-p1" }), openFolder);
      await expect(matched.t3.launchOptions("task-1")).rejects.toThrow("didn't open");
      await expect(launchWith(acme, undefined, openFolder).t3.launchOptions("task-1")).rejects.toThrow("didn't open");
      await expect(
        matched.t3.startThread(
          "task-1",
          {
            prompt: "Do it",
            modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [] },
            runtimeMode: "full-access",
            workspace: { mode: "current_checkout" },
          } as never,
          "user",
        ),
      ).rejects.toThrow("didn't open");
      expect(asked).toHaveLength(3);
      expect(matched.boardName).not.toHaveBeenCalled();
    });
  });

  it("drops the early session and opens one to the new origin when T3 moved while the shell loaded", async () => {
    const home = makeT3Home();
    const inner = t3Fetch();
    const moved = "http://127.0.0.1:3774";
    let shellTries = 0;
    const movingT3: FetchFn = (url, init) => {
      if (url.endsWith("/api/orchestration/shell") && shellTries++ === 0) {
        // T3 restarts on another port: the first shell fetch fails and the next discovery finds the new one.
        writeFileSync(
          join(home, "userdata", "server-runtime.json"),
          JSON.stringify({ version: 1, pid: 2, host: "127.0.0.1", port: 3774, origin: moved, startedAt: "2026-10-12" }),
        );
        return Promise.reject(new Error("connect ECONNREFUSED"));
      }
      return inner(url.replace(moved, ORIGIN), init);
    };
    const fake = fakeServices({ token: "tok", projects: [acme], images: [] });
    const socket = fakeSocket((frame) =>
      frame.tag === "server.getConfig"
        ? success(frame.id, SERVER_CONFIG)
        : success(frame.id, { isRepo: true, refs: [] }),
    );
    const opened: string[] = [];
    const t3 = createT3Integration({
      t3Home: home,
      bus: new EventBus(),
      services: () => fake.services,
      fetch: movingT3,
      openSocket: (url) => {
        opened.push(new URL(url).host);
        return socket.open(url);
      },
    });
    expect((await t3.launchOptions("task-1")).t3ProjectId).toBe("t3-p1");
    expect(opened).toEqual(["127.0.0.1:3773", "127.0.0.1:3774"]);
    expect(socket.closed).toBe(true);
  });

  it("drops the early session when the token changed after it was opened", async () => {
    const inner = t3Fetch();
    const bearers: string[] = [];
    const fake = fakeServices({ token: "old", projects: [acme], images: [] });
    const rotating: FetchFn = (url, init) => {
      if (url.endsWith("/api/auth/websocket-ticket")) {
        bearers.push(String(new Headers(init?.headers).get("authorization")));
        // Rotated after the early session read its token and before the context reads its own.
        if (bearers.length === 1) fake.services.settings.update({ t3Token: "new" });
      }
      return inner(url, init);
    };
    const socket = fakeSocket((frame) =>
      frame.tag === "server.getConfig"
        ? success(frame.id, SERVER_CONFIG)
        : success(frame.id, { isRepo: true, refs: [] }),
    );
    const t3 = createT3Integration({
      t3Home: makeT3Home(),
      bus: new EventBus(),
      services: () => fake.services,
      fetch: rotating,
      openSocket: socket.open,
    });
    expect((await t3.launchOptions("task-1")).t3ProjectId).toBe("t3-p1");
    expect(bearers).toEqual(["Bearer old", "Bearer new"]);
    expect(socket.closed).toBe(true);
  });

  it("says which board a thread and the board's own messages are about, and leaves what somebody wrote", async () => {
    const { services } = fakeServices({ token: "tok", projects: [acme] });
    const socket = fakeSocket((frame) => success(frame.id, { threadId: "th-new", resumed: false }));
    const t3 = createT3Integration({
      t3Home: makeT3Home(),
      bus: new EventBus(),
      services: () => services,
      boardRef: () => ({ id: "k3f9x2ab", name: "Personal" }),
      fetch: t3Fetch(),
      openSocket: socket.open,
    });
    await t3.startThread("task-1", LAUNCH, "user");
    const link = threadLink("l1", "th-wt") as ThreadLink;
    await t3.sendToThread(link, "Review round 1 is waiting", "cmd-1");
    await t3.sendToThread(link, "Use the blue one", "cmd-2", { asTyped: true });
    const [launch, nudge, typed] = socket.sent.map((frame) => JSON.stringify(frame.payload));
    for (const sent of [launch, nudge]) expect(sent).toContain('pass board: \\"k3f9x2ab\\"');
    expect(typed).toContain('"text":"Use the blue one"');
  });

  it("names the board in the prompt as the thread's agent has it", async () => {
    const { services } = fakeServices({ token: "tok", projects: [acme] });
    const socket = fakeSocket((frame) => success(frame.id, { threadId: "th-new", resumed: false }));
    const asked: string[] = [];
    let name: string | null = `${CLOUD_MCP_NAME}-2`;
    const t3 = createT3Integration({
      t3Home: makeT3Home(),
      bus: new EventBus(),
      services: () => services,
      boardName: async (instanceId) => {
        asked.push(instanceId);
        return { name, taken: null };
      },
      fetch: t3Fetch(),
      openSocket: socket.open,
    });
    const prompt = `Call get_task ${onBoardServer(CLOUD_MCP_NAME)} first`;
    await t3.startThread("task-1", { ...LAUNCH, prompt }, "user");
    name = null;
    await t3.startThread("task-1", { ...LAUNCH, prompt }, "user");
    expect(asked).toEqual(["claudeAgent", "claudeAgent"]);
    expect(
      socket.sent.map((frame) => (frame.payload as { initialMessage: { text: string } }).initialMessage.text),
    ).toEqual([`Call get_task ${onBoardServer(`${CLOUD_MCP_NAME}-2`)} first`, prompt]);
  });

  it("starts no thread whose agent has another server under the board's name", async () => {
    const { services } = fakeServices({ token: "tok", projects: [acme] });
    const socket = fakeSocket((frame) => success(frame.id, { threadId: "th-new", resumed: false }));
    let taken: TakenBoardName = { name: CLOUD_MCP_NAME, harness: "claude-code", inProject: true };
    const t3 = createT3Integration({
      t3Home: makeT3Home(),
      bus: new EventBus(),
      services: () => services,
      boardName: async () => ({ name: null, taken }),
      fetch: t3Fetch(),
      openSocket: socket.open,
    });
    const start = (prompt: string) => t3.startThread("task-1", { ...LAUNCH, prompt }, "user");
    const said = `Call get_task ${onBoardServer(CLOUD_MCP_NAME)} first`;
    const refusal = `Claude Code uses "${CLOUD_MCP_NAME}" for another MCP server`;
    await expect(start(said)).rejects.toThrow(refusal);
    // An address in the prompt says nothing: a task's text can link to any.
    await expect(start(`${said}. See https://other.example.com/status`)).rejects.toThrow(refusal);
    // Under the user's own config, where Connect puts the board in beside it.
    taken = { name: CLOUD_MCP_NAME, harness: "codex", inProject: false };
    await expect(start(said)).rejects.toThrow(
      /^Codex uses "cortex" for another MCP server .* Connect Codex to the board/,
    );
    expect(socket.sent).toHaveLength(0);
    // A prompt that names no server.
    await start("Let us work on it");
    expect(socket.sent).toHaveLength(1);
  });

  it("launches a thread and links it to the task", async () => {
    const { t3, socket, added } = setup((frame) => success(frame.id, { threadId: "th-new", resumed: false }));
    const commandId = "6f1c7f2e-2d8f-4f0b-9a57-0c7f0e5b1d2a";
    const link = await t3.startThread("task-1", { ...LAUNCH, commandId }, "user");
    expect(socket.sent).toHaveLength(1);
    expect(socket.sent[0]!.tag).toBe("orchestration.launchThread");
    expect(socket.sent[0]!.payload).toMatchObject({
      commandId,
      projectId: "t3-p1",
      title: "#9 Hand off",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
      initialMessage: { text: "Let us work on #9", attachments: [] },
    });
    expect(added).toEqual([
      { taskId: "task-1", input: { t3Thread: { environmentId: ENV_ID, threadId: "th-new" } }, actor: "user" },
    ]);
    expect(link.kind).toBe("t3_thread");
  });

  it("asks a launch's last word after its options and branches, and sends no launch it refuses", async () => {
    const { t3, socket, added } = setup((frame) => {
      if (frame.tag === "server.getConfig") return success(frame.id, SERVER_CONFIG);
      if (frame.tag === "vcs.listRefs") return success(frame.id, { isRepo: true, refs: [] });
      return success(frame.id, { threadId: "th-auto", resumed: false });
    });
    const seen: string[][] = [];
    const refused = new Error("its T3 Code thread may still be at work");
    const beforeLaunch = async () => {
      seen.push(socket.sent.map((f) => f.tag));
      throw refused;
    };
    await expect(
      t3.launchTaskThread(
        "task-1",
        {
          prompt: "x",
          commandId: "c",
          work: true,
          baseRef: "main",
          beforeLaunch,
        },
        "o",
      ),
    ).rejects.toBe(refused);
    expect(seen).toEqual([["server.getConfig", "vcs.listRefs"]]);
    expect(socket.sent.map((f) => f.tag)).not.toContain("orchestration.launchThread");
    expect(added).toEqual([]);
  });

  describe("with pasted images", () => {
    const IMAGE_A = "0b6c1f0e-3a4d-4c1e-9d7a-2f5b8c9e1a11";
    const IMAGE_B = "7d3e9a52-1c8f-4b6a-a0e4-5c2d7f8b3e22";
    const THREAD_ID = "5a1d7c3e-8f2b-4e6a-9c0d-1b2e3f4a5b6c";
    const COMMAND_ID = "6f1c7f2e-2d8f-4f0b-9a57-0c7f0e5b1d2a";

    const images = (): FakeImage[] => {
      const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-launch-images-`));
      tempDirs.push(dir);
      return [
        { id: IMAGE_A, mime: "image/png", filename: "bug.png", bytes: "png-bytes" },
        { id: IMAGE_B, mime: "image/webp", filename: "after", bytes: "webp!" },
      ].map(({ bytes, ...image }) => {
        const path = join(dir, image.id);
        writeFileSync(path, bytes);
        return { ...image, taskId: null, size: bytes.length, createdAt: "", path };
      });
    };

    /** T3's upload endpoint: records each POST, answering 204 unless `status` says otherwise. */
    const uploads = (status = 204) => {
      const posts: Array<{ url: string; type: string | null; body: string }> = [];
      const base = t3Fetch();
      const fetch: FetchFn = async (url, init) => {
        if (!url.includes("/api/attachments/upload/")) return base(url, init);
        posts.push({
          url,
          type: new Headers(init?.headers).get("content-type"),
          body: Buffer.from(init?.body as Uint8Array).toString(),
        });
        return new Response(status === 204 ? null : "Content-Length must match", { status });
      };
      return { posts, fetch };
    };

    const reply = (frame: SentFrame) => {
      if (frame.tag === "attachments.createUploadUrl") {
        const name = (frame.payload as { name: string }).name;
        return success(frame.id, {
          attachmentId: `pending-${name}`,
          relativeUrl: `/api/attachments/upload/${name}?token=t`,
          expiresAt: 0,
        });
      }
      return success(frame.id, { threadId: THREAD_ID, resumed: false });
    };

    it("sends the same command and thread id again on a retry", async () => {
      const { t3, socket } = setup(reply, "tok", uploads().fetch, images());
      const input = { ...LAUNCH, commandId: COMMAND_ID, threadId: THREAD_ID, attachmentIds: [IMAGE_A] };
      await t3.startThread("task-1", input, "user");
      await t3.startThread("task-1", input, "user");
      const launches = socket.sent
        .filter((f) => f.tag === "orchestration.launchThread")
        .map((f) => f.payload as { commandId: string; threadId: string });
      expect(launches.map((p) => [p.commandId, p.threadId])).toEqual([
        [COMMAND_ID, THREAD_ID],
        [COMMAND_ID, THREAD_ID],
      ]);
    });

    it("starts nothing when T3 refuses an upload or an image is gone", async () => {
      const refused = setup(reply, "tok", uploads(400).fetch, images());
      await expect(
        refused.t3.startThread("task-1", { ...LAUNCH, attachmentIds: [IMAGE_A, IMAGE_B] }, "user"),
      ).rejects.toThrow("T3 Code refused bug.png (400: Content-Length must match)");
      expect(refused.socket.sent.map((f) => f.tag)).toEqual(["attachments.createUploadUrl"]);
      expect(refused.added).toEqual([]);
      expect(refused.claimed).toEqual([]);

      const gone = setup(reply, "tok", uploads().fetch, []);
      await expect(gone.t3.startThread("task-1", { ...LAUNCH, attachmentIds: [IMAGE_A] }, "user")).rejects.toThrow(
        "gone",
      );
      expect(gone.socket.sent).toEqual([]);
    });

    it("never sends an image to another host than T3's", async () => {
      const t3Uploads = uploads();
      const elsewhere = (frame: SentFrame) =>
        frame.tag === "attachments.createUploadUrl"
          ? success(frame.id, { attachmentId: "p", relativeUrl: "//evil.example/upload", expiresAt: 0 })
          : reply(frame);
      const { t3, socket } = setup(elsewhere, "tok", t3Uploads.fetch, images());
      await expect(t3.startThread("task-1", { ...LAUNCH, attachmentIds: [IMAGE_A] }, "user")).rejects.toThrow(
        "Unexpected upload URL",
      );
      expect(t3Uploads.posts).toEqual([]);
      expect(socket.sent.map((f) => f.tag)).not.toContain("orchestration.launchThread");
    });
  });

  it("tags an unreadable launch result so a retry keeps its commandId", async () => {
    const { t3, added } = setup((frame) => success(frame.id, { unexpected: true }));
    await expect(t3.startThread("task-1", LAUNCH, "user")).rejects.toMatchObject({
      code: "VALIDATION",
      details: { t3: "protocol-after-send" },
    });
    expect(added).toEqual([]);
  });

  it("interrupts the turn going in a linked thread and holds its queue, and does nothing when none is", async () => {
    const { t3, socket } = setup((frame) => success(frame.id, { sequence: 1 }));
    await t3.discover();
    expect(await t3.interruptThread(threadLink("l1", "th-run") as ThreadLink, "the task moved away")).toBe(true);
    expect(socket.sent.map((f) => f.payload)).toEqual([
      {
        type: "run.interrupt",
        commandId: expect.any(String),
        threadId: "th-run",
        runId: expect.any(String),
        reason: "the task moved away",
        holdQueue: true,
      },
    ]);
    expect(await t3.interruptThread(threadLink("l2", "th-wt") as ThreadLink, "x")).toBe(false);
    expect(socket.sent).toHaveLength(1);
  });

  it("asks a message's and a retry's last word as each goes, and sends nothing it refuses", async () => {
    const { t3, socket } = setup((frame) => success(frame.id, { sequence: 1 }));
    const refused = new Error("its leave from the board to start ran out");
    let asked = 0;
    const beforeSend = async () => {
      asked++;
      throw refused;
    };
    const link = threadLink("l1", "th-wt") as ThreadLink;
    await expect(t3.sendToThread(link, "Continue", "cmd-1", { beforeSend })).rejects.toBe(refused);
    await expect(t3.retryPreparation(link, "run-1", "sail-r1-retry", { beforeSend })).rejects.toBe(refused);
    expect(asked).toBe(2);
    expect(socket.sent).toEqual([]);
  });
});

describe("T3 resolveThread", () => {
  const setup = (opts: { token?: string | null; runtime?: boolean; shellStatus?: number } = {}) => {
    const fake = fakeServices({ token: opts.token === undefined ? "tok" : opts.token });
    return createT3Integration({
      t3Home: makeT3Home({ runtime: opts.runtime ?? true }),
      bus: new EventBus(),
      services: () => fake.services,
      fetch: t3Fetch(opts.shellStatus ? { shellStatus: opts.shellStatus } : {}),
      log: { warn: () => {} },
    });
  };
  const ref = (threadId: string) => ({ environmentId: ENV_ID, threadId });

  it("takes a browser URL of this T3 and ignores everything else", async () => {
    const t3 = setup();
    expect(await t3.resolveThread(`${ORIGIN}/${ENV_ID}/${COPIED_ID}`)).toEqual({ ref: ref(COPIED_ID) });
    expect(await t3.resolveThread("https://example.com/a/b")).toBeNull();
    expect(await t3.resolveThread("ABC-123")).toBeNull();
    expect(await t3.resolveThread("t3code://threads/env/th-run")).toBeNull();
  });
});
