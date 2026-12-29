import { z } from "zod";
import { Sha256Hex } from "./moves.ts";

// Moving a whole Cortex to another host (ADR 0043, docs/features/server-moves.md). The old Cortex starts the move and
// makes every call; the new one answers, either a Cortex its owner installed, at its address, or one a joined machine's
// runner starts for the move, reached over that runner's connection. Every board, `server.sqlite` and every image travel
// as one copy, so devices and machines come along and nothing joins again.

/** The new Cortex. GET: the owner's question; POST: their answer. */
export const SERVER_MOVE_ALLOW_PATH = "/auth/server-move";
/** The new Cortex. POST `ServerMoveKeyExchange`: the code and the secret, for the server-move key. */
export const SERVER_MOVE_KEY_PATH = "/auth/server-move/key";
/** The new Cortex: the move API, with the server-move key as a bearer token. `/server-moves/<id>/…` */
export const SERVER_MOVES_PATH = "/server-moves";
/** The new Cortex, open: whether it takes a server move, and the schemas it reads (`ServerMoveHello`). */
export const SERVER_MOVE_HELLO_PATH = "/server-moves/hello";
/** The new Cortex, with a Move back's return key: makes the move that brings the server back (`ServerMoveBack`). */
export const SERVER_MOVE_BACK_PATH = "/server-moves/back";
/** Either Cortex: its own side, for a page of its own. */
export const LOCAL_SERVER_MOVES_PATH = "/api/server-moves";
/** The old Cortex: where the owner's browser comes back to with the new one's answer. */
export const SERVER_MOVE_ALLOWED_PATH = "/api/server-moves/allowed";

/** A runner, over its connection: the server it works for moved, so it connects to the new address. */
export const FLEET_SERVER_MOVED_PATH = "/fleet/server-moved";
/** A runner, over its connection. GET: whether it can host a Cortex (`ServerMoveHostInfo`); POST: start one; DELETE: stop it. */
export const FLEET_SERVER_MOVE_PATH = "/fleet/server-move";
/** A runner, over its connection: the move API of the Cortex it hosts, `<this>/server-moves/<id>/…`. */
export const FLEET_SERVER_MOVE_RELAY_PATH = "/fleet/server-move/relay";

/**
 * The header a relayed call carries the move's key in: over a machine's connection, `authorization` is the connection's
 * own. The runner hands it on as the bearer token.
 */
export const SERVER_MOVE_KEY_HEADER = "x-server-move-key";

/** What both sides speak. Another number is refused, saying which side to update. */
export const SERVER_MOVE_PROTOCOL = 1;
/** How long a code lasts once the owner said yes: the browser is sent on to the old Cortex at once. */
export const SERVER_MOVE_CODE_MS = 60_000;
/** How long the key copies for. */
export const SERVER_MOVE_COPY_MS = 60 * 60_000;
/** How long the old copy is kept, archived and read-only, with Move back on the new host. */
export const SERVER_MOVE_KEEP_DAYS = 7;
export const SERVER_MOVE_KEEP_MS = SERVER_MOVE_KEEP_DAYS * 24 * 60 * 60_000;
/** How long the images sent ahead wait for the work here to end, before the move ends and the new host drops them. */
export const SERVER_MOVE_HOLD_MS = 24 * 60 * 60_000;
/** How long the new Cortex has to start on the copy after the switch, before the old one turns itself back on. */
export const SERVER_MOVE_ARRIVE_MS = 5 * 60_000;
/** Files travel in pieces of at most this, so a proxy's limit on a body isn't met and a failed one is sent again. */
export const SERVER_MOVE_PART_BYTES = 4 * 1024 * 1024;
/** The most a server move carries, databases and images together. */
export const SERVER_MOVE_MAX_BYTES = 16 * 1024 * 1024 * 1024;

/** A server move's id, as it goes into paths. */
export const ServerMoveId = z.string().regex(/^[a-z0-9]{16}$/);

export const ServerMoveKeyExchange = z.object({
  code: z.string().min(1).max(100),
  secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
export type ServerMoveKeyExchange = z.infer<typeof ServerMoveKeyExchange>;

/** Why a board can't leave now, as the server moves. Each names what is in the way. */
export const BoardMoveRefusalKind = z.enum(["running", "held"]);
export type BoardMoveRefusalKind = z.infer<typeof BoardMoveRefusalKind>;

export const BoardMoveRefusal = z.object({
  kind: BoardMoveRefusalKind,
  message: z.string(),
  /** What it is about, one line each: tasks, machines, projects. */
  items: z.array(z.string()),
});
export type BoardMoveRefusal = z.infer<typeof BoardMoveRefusal>;

/** A path in the copy, relative to its data dir and never out of it. */
const ServerMovePath = z
  .string()
  .max(300)
  .regex(/^(?:[A-Za-z0-9_-][A-Za-z0-9._-]{0,100}\/){0,4}[A-Za-z0-9_-][A-Za-z0-9._-]{0,100}$/)
  .refine((path) => !path.split("/").includes(".."), "no .. in a path");

/** A file of the copy, by its path in the data dir: a database or an image. */
export const ServerMoveFile = z.object({
  path: ServerMovePath,
  // An image or a board's instance id travels as a `file`.
  kind: z.enum(["database", "file"]),
  bytes: z.number().int().min(0),
  sha256: Sha256Hex,
  parts: z.number().int().min(0),
});
export type ServerMoveFile = z.infer<typeof ServerMoveFile>;

/** A board of the server as the copy has it: what the new Cortex checks its copy against. */
export const ServerMoveBoard = z.object({
  id: z.string(),
  name: z.string(),
  /** It ran before the move archived it, and runs again on the new host once it is confirmed. */
  active: z.boolean(),
  /** Its database's file in the copy, one of the manifest's `database` files. */
  database: ServerMovePath,
  tasks: z.number().int(),
  projects: z.number().int(),
});
export type ServerMoveBoard = z.infer<typeof ServerMoveBoard>;

/** What a server's copy is made of, so the new Cortex can check it has all of it. */
export const ServerMoveManifest = z.object({
  /** Where the copy comes from, the old Cortex's address, which the archived copy keeps saying. */
  from: z.string().max(300),
  files: z.array(ServerMoveFile).min(1).max(200_000),
  boards: z.array(ServerMoveBoard).min(1),
  counts: z.object({ devices: z.number().int(), machines: z.number().int() }),
  /** The old Cortex's schemas: a new one that reads older ones is refused before anything is sent. */
  serverSchema: z.number().int(),
  boardSchema: z.string(),
});
export type ServerMoveManifest = z.infer<typeof ServerMoveManifest>;

/** The secrets of the old Cortex, open, which the new one seals again under its own key (ADR 0043). */
export const ServerMoveSecrets = z.object({
  server: z.record(z.string(), z.string()),
  boards: z.record(z.string(), z.record(z.string(), z.string())),
});
export type ServerMoveSecrets = z.infer<typeof ServerMoveSecrets>;

/** `GET SERVER_MOVE_HELLO_PATH`. */
export const ServerMoveHello = z.object({
  protocol: z.number().int(),
  serverSchema: z.number().int(),
  boardSchema: z.string(),
  /** It takes images before the manifest, while the old Cortex's boards still run. One from before that doesn't say. */
  imagesFirst: z.boolean().default(false),
});
export type ServerMoveHello = z.infer<typeof ServerMoveHello>;

/** The query of `GET SERVER_MOVE_ALLOW_PATH`, and the fields of its form. */
export const ServerMoveAllowRequest = z.object({
  challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  /** The old Cortex's address: the only one the owner's browser is sent back to, with the code. */
  from: z.string().trim().min(1).max(300),
});
export type ServerMoveAllowRequest = z.infer<typeof ServerMoveAllowRequest>;

/** What the owner's yes gives the old Cortex: a key for this one move. */
export const ServerMoveKey = z.object({ moveId: ServerMoveId, key: z.string().min(32).max(100) });
export type ServerMoveKey = z.infer<typeof ServerMoveKey>;

/** `POST SERVER_MOVE_BACK_PATH`, with the return key: the move that brings the server back here. */
export const ServerMoveBack = z.object({ moveId: ServerMoveId });
/** What a Move back asks with: the address of the Cortex the server goes back from. */
export const ServerMoveBackRequest = z.object({ from: z.string().trim().min(1).max(300) });
export type ServerMoveBack = z.infer<typeof ServerMoveBack>;

/**
 * Where a move stands on the new Cortex:
 * - `allowed`: the copy is coming.
 * - `built`: the copy is whole and checked, apart from the data in use.
 * - `switching`: it is starting again on the copy.
 * - `arrived`: it runs on the copy, read-only, until the old Cortex confirms.
 * - `on`: confirmed: its boards run.
 * - `rolling-back`: its boards are archived for a roll back, which it finishes, after a restart too.
 * - `rolled-back`: the owner went back to the old Cortex; this one is read-only again.
 * - `cancelled`: ended before the switch; the copy is gone.
 */
export const ServerMoveReceiverState = z.enum([
  "allowed",
  "built",
  "switching",
  "arrived",
  "on",
  "rolling-back",
  "rolled-back",
  "cancelled",
]);
export type ServerMoveReceiverState = z.infer<typeof ServerMoveReceiverState>;

/** A machine as the new Cortex sees it after the switch. */
export const ServerMoveRunner = z.object({ id: z.string(), name: z.string(), connected: z.boolean() });
export type ServerMoveRunner = z.infer<typeof ServerMoveRunner>;

/** `GET /server-moves/<id>`: where the move stands on the new Cortex. */
export const ServerMoveReceiverStatus = z.object({
  id: ServerMoveId,
  state: ServerMoveReceiverState,
  /** Why it was cancelled, or why the copy didn't build. */
  why: z.string().nullable(),
  /** The new Cortex's address, where browsers sign in. */
  address: z.string(),
  /** How its owner signs in there. */
  signIn: z.string(),
  /** Moving to passkey sign-in: the one-time link that adds the owner's first passkey there. */
  setupLink: z.string().nullable(),
  /** After the switch: the machines, and whether each connected again. */
  runners: z.array(ServerMoveRunner),
  /** After the switch: whether the owner has signed in there since. */
  ownerSignedIn: z.boolean(),
});
export type ServerMoveReceiverStatus = z.infer<typeof ServerMoveReceiverStatus>;

/** `POST /server-moves/<id>/files`: what the old Cortex will send. Sent again, it says what is still missing. */
export const ServerMoveMissing = z.object({
  /** For each file by its index in the manifest, the parts still to come. */
  files: z.array(z.tuple([z.number().int(), z.array(z.number().int())])),
});
export type ServerMoveMissing = z.infer<typeof ServerMoveMissing>;

/**
 * `POST /server-moves/<id>/images`: the images the old Cortex sends while its boards still run, known by their content
 * alone, answered with a `ServerMoveMissing` of this list. What is kept of them the manifest then doesn't miss.
 */
export const ServerMoveImages = z.object({
  files: z.array(ServerMoveFile.pick({ bytes: true, sha256: true, parts: true })).max(200_000),
});
export type ServerMoveImages = z.infer<typeof ServerMoveImages>;

/** `POST /server-moves/<id>/confirm`: the old Cortex let go; the key the new one keeps for Move back. */
export const ServerMoveConfirm = z.object({
  returnKey: z.string().min(32).max(100),
  /** The machine the old Cortex ran on, as this one knows it: a Move back goes to it there. */
  fromMachine: z
    .object({ id: z.string().max(64), name: z.string().max(200) })
    .nullable()
    .default(null),
  /** The old Cortex stops once the move is done, so a Move back starts it again on its machine. */
  fromStops: z.boolean().default(false),
});
export type ServerMoveConfirm = z.infer<typeof ServerMoveConfirm>;

// --- The joined machine's runner, which hosts the new Cortex for the move ---

/**
 * How the new Cortex lets its owner in. `local` trusts whoever is on that computer, so it is only for moving back to the
 * computer the server left, where it ran as that computer's own (ADR 0041).
 */
export const ServerMoveSignInKind = z.enum(["tailscale", "passkey", "oidc", "workos", "local"]);
export type ServerMoveSignInKind = z.infer<typeof ServerMoveSignInKind>;

export const ServerMoveSignIn = z.object({
  kind: ServerMoveSignInKind,
  /** The address browsers reach the new Cortex at: https, through the proxy before it. */
  publicUrl: z.string().trim().min(1).max(300),
  /** Who may sign in, for every kind but passkey. */
  ownerEmail: z.string().trim().max(300).default(""),
  oidc: z
    .object({ issuer: z.string().max(300), clientId: z.string().max(300), clientSecret: z.string().max(500) })
    .nullable()
    .default(null),
  workos: z
    .object({ apiKey: z.string().max(300), clientId: z.string().max(300) })
    .nullable()
    .default(null),
});
export type ServerMoveSignIn = z.infer<typeof ServerMoveSignIn>;

/** `GET FLEET_SERVER_MOVE_PATH`: whether this machine can host the server, and what it knows of its tailnet. */
export const ServerMoveHostInfo = z.object({
  /** It runs in the background service, which keeps a Cortex running after the move and a reboot. */
  service: z.boolean(),
  platform: z.string(),
  /** Its name on the owner's tailnet (`engine.tailnet.ts.net`), when Tailscale runs there. */
  tailnetName: z.string().nullable(),
  /** The port the Cortex would listen on there. */
  port: z.number().int(),
  /**
   * The socket `tailscale serve` is pointed at for Tailscale sign-in (`tailscale serve --bg unix:<it>`); null where serve
   * has none (Windows).
   */
  serveSocket: z.string().nullable().default(null),
  /** What its Cortex data dir holds: nothing, the archived copy of a server that moved away, or a server in use. */
  dataDir: z.enum(["empty", "moved-away", "in-use"]),
  /** Why it can't host the server now, in a sentence; null when it can. */
  why: z.string().nullable(),
});
export type ServerMoveHostInfo = z.infer<typeof ServerMoveHostInfo>;

/** `POST FLEET_SERVER_MOVE_PATH`: start a Cortex here for this move, which only this key opens. */
export const ServerMoveHostRequest = z.object({
  moveId: ServerMoveId,
  /** The key's hash, for a move to an empty data dir. */
  keyHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  /** Moving back: the move the copy here left by, whose return key the old Cortex brings. */
  backFrom: ServerMoveId.nullable().default(null),
  signIn: ServerMoveSignIn,
  /** The old Cortex's address, which the new one names in what it shows. */
  from: z.string().trim().min(1).max(300),
});
export type ServerMoveHostRequest = z.infer<typeof ServerMoveHostRequest>;

/** `POST FLEET_SERVER_MOVED_PATH`. */
export const ServerMovedNotice = z.object({
  /** The new address, which the runner checks accepts its credential as the same server before it keeps it. */
  url: z.string().trim().min(1).max(300),
});
export type ServerMovedNotice = z.infer<typeof ServerMovedNotice>;

// --- The old Cortex's side, as its wizard shows it ---

/** Where the server goes. */
export const ServerMoveTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("machine"), machineId: z.string().min(1).max(64), signIn: ServerMoveSignIn }),
  z.object({ kind: z.literal("address"), url: z.string().trim().min(1).max(300) }),
  /** Move back, on a server that arrived by a move within the week. */
  z.object({ kind: z.literal("back") }),
]);
export type ServerMoveTarget = z.infer<typeof ServerMoveTarget>;

/** `POST LOCAL_SERVER_MOVES_PATH`. */
export const StartServerMoveInput = z.object({
  target: ServerMoveTarget,
  /**
   * The id of a move waiting for its owner to allow it, which this start replaces. Without it a waiting move refuses
   * the start: a window that hadn't seen it would otherwise cancel it.
   */
  replace: z.string().max(64).optional(),
});
export type StartServerMoveInput = z.infer<typeof StartServerMoveInput>;

/** A joined machine as the wizard offers it. */
export const ServerMoveMachine = z.object({
  id: z.string(),
  name: z.string(),
  connected: z.boolean(),
  /** What it said of itself; null when it couldn't be asked (not connected, or too old to host one). */
  host: ServerMoveHostInfo.nullable(),
  /** Why it can't take the server now; null when it can. */
  why: z.string().nullable(),
});
export type ServerMoveMachine = z.infer<typeof ServerMoveMachine>;

/** `GET LOCAL_SERVER_MOVES_PATH/preview`: what would move, where it can go, and what stands in the way now. */
export const ServerMovePreview = z.object({
  /** This Cortex's own sign-in, which the new host can't keep when it is `local`. */
  signIn: z.string(),
  /** This Cortex runs on this computer (`local` sign-in, or a runner inside it). */
  onThisComputer: z.boolean(),
  refusals: z.array(BoardMoveRefusal),
  counts: z.object({
    boards: z.number().int(),
    tasks: z.number().int(),
    devices: z.number().int(),
    machines: z.number().int(),
    images: z.number().int(),
  }),
  machines: z.array(ServerMoveMachine),
  /** On a server that arrived by a move within the week: where Move back goes, and until when. */
  back: z.object({ address: z.string(), until: z.string(), machine: z.string().nullable() }).nullable(),
});
export type ServerMovePreview = z.infer<typeof ServerMovePreview>;

/**
 * - `allowing`: waiting for the owner's yes on the new Cortex.
 * - `checking`, `starting` (a machine's Cortex), `archiving`, `copying`, `building`, `switching` (it starts again on the
 *   copy), `confirming`: under way.
 * - `images`: the images go ahead, with every board still open.
 * - `on-hold`: the images are there, and something at work here (`refusals`) keeps the boards from going read-only: they
 *   stay open until the owner tries again.
 * - `verifying`: switched; the owner checks the runners and their sign-in, then finishes or rolls back.
 * - `waiting`: the new Cortex can't be reached; it is asked again.
 * - `rolling-back`: going back to the old Cortex.
 * - `done`, `rolled-back`, `failed`, `cancelled`: over.
 */
export const ServerMoveStage = z.enum([
  "allowing",
  "checking",
  "starting",
  "images",
  "on-hold",
  "archiving",
  "copying",
  "building",
  "switching",
  "confirming",
  "verifying",
  "waiting",
  "rolling-back",
  "done",
  "rolled-back",
  "failed",
  "cancelled",
]);
export type ServerMoveStage = z.infer<typeof ServerMoveStage>;

export const isServerMoveOver = (stage: ServerMoveStage): boolean =>
  stage === "done" || stage === "rolled-back" || stage === "failed" || stage === "cancelled";

/** A runner as the old Cortex re-pointed it. */
export const ServerMoveRunnerView = z.object({
  /** The machine's id on the server's list: two machines may share a name. */
  id: z.string(),
  name: z.string(),
  /** `moved`: it took the new address. `refused`: it answered but didn't take it. `unreached`: it wasn't connected. */
  state: z.enum(["moved", "refused", "unreached"]),
  /** Why, for one that didn't follow. */
  why: z.string().nullable(),
  /** On the new host: whether it connected there. */
  connected: z.boolean(),
});
export type ServerMoveRunnerView = z.infer<typeof ServerMoveRunnerView>;

export const ServerMoveProgress = z.object({
  done: z.number().int(),
  total: z.number().int(),
  bytes: z.number().int(),
  totalBytes: z.number().int(),
});
export type ServerMoveProgress = z.infer<typeof ServerMoveProgress>;

/** A move as the wizard shows it, on the Cortex that leaves. */
export const ServerMoveView = z.object({
  id: ServerMoveId,
  /** Where it goes, in words: a machine's name or an address. */
  to: z.string(),
  targetKind: z.enum(["machine", "address", "back"]),
  /** The new host's address, once it is known. */
  address: z.string().nullable(),
  stage: ServerMoveStage,
  /** What is copied of this part of the move (the images, then the rest), in files and in bytes. */
  progress: ServerMoveProgress.nullable(),
  /** Every board here is archived for the move. Until then people and agents keep working. */
  readOnly: z.boolean(),
  error: z.string().nullable(),
  refusals: z.array(BoardMoveRefusal),
  signIn: z.string().nullable(),
  /** Moving to passkey sign-in: the link that adds the owner's passkey on the new host, once and for 30 minutes. */
  setupLink: z.string().nullable(),
  runners: z.array(ServerMoveRunnerView),
  /** The command that connects a runner that didn't follow, with a code made on the new host. */
  connectCommand: z.string().nullable(),
  ownerSignedIn: z.boolean(),
  /** After a done move: the old copy stays until then, and Move back is offered on the new host. */
  keptUntil: z.string().nullable(),
  startedAt: z.string(),
  updatedAt: z.string(),
});
export type ServerMoveView = z.infer<typeof ServerMoveView>;

/** On a Cortex that arrived by a move: where from, and whether it can still go back. */
export const ArrivedServerView = z.object({
  moveId: ServerMoveId,
  from: z.string(),
  /** The machine the old copy is on, when it was this server's machine; null for an address. */
  machine: z.string().nullable(),
  at: z.string(),
  keptUntil: z.string(),
  /** Move back is still possible: within the week, with the return key. */
  canMoveBack: z.boolean(),
  /** The week is over: the old copy can be deleted. */
  canDeleteOld: z.boolean(),
  oldDeleted: z.boolean(),
});
export type ArrivedServerView = z.infer<typeof ArrivedServerView>;

/** `GET LOCAL_SERVER_MOVES_PATH/current`. */
export const CurrentServerMove = z.object({
  move: ServerMoveView.nullable(),
  arrived: ArrivedServerView.nullable(),
  /** On the old Cortex after it moved: where the server is now. */
  movedTo: z.object({ address: z.string(), at: z.string(), until: z.string() }).nullable(),
});
export type CurrentServerMove = z.infer<typeof CurrentServerMove>;

/** `POST LOCAL_SERVER_MOVES_PATH`: the move, and the address the owner opens to allow it (an installed Cortex only). */
export const StartedServerMove = z.object({ move: ServerMoveView, allowUrl: z.string().nullable() });
export type StartedServerMove = z.infer<typeof StartedServerMove>;
