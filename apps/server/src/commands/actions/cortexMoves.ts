import {
  beforeTheMove,
  isServerMoveOver,
  moveHeadline,
  NO_TAILSCALE_ON_WINDOWS,
  noTailscaleOn,
  platformName,
  runnerLine,
  serverCounts,
  verifyProblems,
  type BoardMoveRefusal,
  type CommandArgs,
  type CurrentServerMove,
  type ServerMoveMachine,
  type ServerMovePreview,
  type ServerMoveTarget,
  type ServerMoveView,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { moveOrigin } from "../../serverMoves/receiver.ts";
import type { ServerMoveSender } from "../../serverMoves/sender.ts";
import { publicOrigin } from "../../signInConfig.ts";
import { oneNamed } from "../named.ts";
import { ago, columns, lines } from "../text.ts";
import { action, type CommandOn } from "../types.ts";
import { serverOf } from "./server.ts";

// Moving the whole server from a terminal (docs/features/server-moves.md). Its one-time links are never in what a
// command gives but for the address its owner allows the move at, which only whoever started it is shown (`kept`).

const ON_THE_BOARD = "Settings → Cortex";

function senderOf(on: CommandOn): ServerMoveSender {
  const moves = serverOf(on).serverMoves();
  if (!moves) throw new AppError("NOT_FOUND", "This server doesn't move");
  return moves.sender;
}

/** A move without the link that adds a passkey on the new host: that one lets its reader in, so the board alone has it. */
type ShownMove = Omit<ServerMoveView, "setupLink"> & { hasSetupLink: boolean };
const shown = ({ setupLink, ...move }: ServerMoveView): ShownMove => ({ ...move, hasSetupLink: setupLink !== null });

const refusalLines = (refusals: readonly BoardMoveRefusal[]): string[] =>
  refusals.flatMap(({ message, items }) => [`  ${message}`, ...items.map((item) => `    ${item}`)]);

function moveText(move: ShownMove): string {
  const { title, line } = moveHeadline(move);
  const verifying = move.stage === "verifying";
  return lines(
    `${title}. ${line}`,
    move.error && move.stage !== "cancelled" && `Problem: ${move.error}`,
    ...refusalLines(move.refusals),
    move.address && !isServerMoveOver(move.stage) && `Its new address: ${move.address}`,
    move.runners.length > 0 && `Machines:\n${columns(move.runners.map((r) => [`  ${r.name}`, runnerLine(r)]))}`,
    move.connectCommand && `A machine that didn't follow joins with: ${move.connectCommand}`,
    move.hasSetupLink && `The one-time link that adds your passkey there is on the board, in ${ON_THE_BOARD}.`,
    ...(verifying ? verifyProblems(move).map((problem) => `Still to check: ${problem}`) : []),
    verifying && "Then `cortex move finish`, or `cortex move rollback` to bring it back here.",
    move.stage === "on-hold" && `Try again or cancel it on the board, in ${ON_THE_BOARD}.`,
    move.keptUntil && `The copy here is kept until ${move.keptUntil}.`,
  );
}

const canTake = ({ host }: ServerMoveMachine): string =>
  host?.tailnetName
    ? `can take it, on your tailnet as ${host.tailnetName}`
    : `can take it${host ? `, ${platformName(host.platform)}` : ""}`;

function previewText(preview: ServerMovePreview, { move, arrived }: ShownCurrent): string {
  const underWay = move && !isServerMoveOver(move.stage);
  return lines(
    move && moveText(move),
    arrived &&
      `Moved here from ${arrived.machine ?? arrived.from} ${ago(arrived.at)}.${arrived.canMoveBack ? ` \`cortex move start --back\` moves it back, until ${arrived.keptUntil}.` : ""}`,
    (move ?? arrived) && "",
    `A move takes along ${serverCounts(preview)}.`,
    !underWay && preview.refusals.length > 0 && "At work now. A move waits, once the images are copied, until it ends:",
    ...(underWay ? [] : refusalLines(preview.refusals)),
    preview.machines.length === 0
      ? "No other machine has joined. `machines add` adds one, or move to a Cortex you installed, with `cortex move start --to <address>`."
      : `Machines:\n${columns(preview.machines.map((m) => [`  ${m.name}`, m.why ?? canTake(m)]))}`,
  );
}

type ShownCurrent = Omit<CurrentServerMove, "move"> & { move: ShownMove | null };
const currentOf = (sender: ServerMoveSender): ShownCurrent => {
  const { move, ...rest } = sender.current();
  return { ...rest, move: move && shown(move) };
};

/** An address as it is typed, with or without its `https://`, as the origin a move takes. */
function originTyped(typed: string, flag: string): string {
  const origin = moveOrigin(/^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`);
  if (!origin) throw new AppError("VALIDATION", `${flag} takes an https address, such as https://cortex.example.com`);
  return origin;
}

interface Settled {
  target: ServerMoveTarget;
  /** Where it goes, in words. */
  to: string;
  /** What the owner has to do on the machine first. */
  first: string | null;
  /** The move that still waits for its owner's yes there, which this one takes the place of. */
  replace: { id: string; to: string } | null;
}
type StartArgs = CommandArgs<"cortex move start">;

async function targetOf(args: StartArgs, sender: ServerMoveSender): Promise<Omit<Settled, "replace">> {
  const { machine: named, url, back, signIn = "passkey", address, email } = args;
  if ([named !== undefined, url !== undefined, back === true].filter(Boolean).length !== 1) {
    throw new AppError("VALIDATION", "Say where it goes: --machine <machine>, --to <address> or --back");
  }
  if (named === undefined && (args.signIn ?? address ?? email) !== undefined) {
    throw new AppError("VALIDATION", "--sign-in, --address and --email are for a move to a --machine");
  }
  if (url !== undefined) {
    const to = originTyped(url, "--to");
    return { target: { kind: "address", url: to }, to, first: null };
  }
  const preview = await sender.preview();
  if (named === undefined) {
    if (!preview.back) throw new AppError("CONFLICT", "There is nothing to move back to");
    return { target: { kind: "back" }, to: preview.back.machine ?? preview.back.address, first: null };
  }
  const machine = oneNamed(preview.machines, named, { what: "machine", many: "machines", list: "cortex move preview" });
  if (machine.why) throw new AppError("CONFLICT", `${machine.name} can't take the server: ${machine.why}`);
  const tailnet = machine.host?.tailnetName;
  if (address === undefined && !tailnet) {
    throw new AppError("VALIDATION", `${machine.name} says no address of its own. Pass --address <https address>`);
  }
  const publicUrl = originTyped(address ?? tailnet!, "--address");
  if (signIn === "tailscale" && noTailscaleOn(machine.host)) throw new AppError("VALIDATION", NO_TAILSCALE_ON_WINDOWS);
  if (signIn === "tailscale" && !/^[^\s@]+@[^\s@]+$/.test(email ?? "")) {
    throw new AppError("VALIDATION", "Tailscale sign-in needs --email, the email you sign in to Tailscale with");
  }
  const { before, command, after } = beforeTheMove(signIn, machine.host, publicUrl);
  return {
    target: {
      kind: "machine",
      machineId: machine.id,
      signIn: {
        kind: signIn,
        publicUrl,
        ownerEmail: signIn === "tailscale" ? email! : "",
        oidc: null,
        workos: null,
      },
    },
    to: machine.name,
    first: `${before}${command ? `\`${command}\`` : ""}${after}`,
  };
}

/** The move the page shows, for a command that ends it. */
function moveUnderWay(sender: ServerMoveSender, id?: string): ServerMoveView {
  const { move } = sender.current();
  if (!move || (isServerMoveOver(move.stage) && id === undefined) || (id !== undefined && move.id !== id)) {
    throw new AppError("CONFLICT", "No move is under way. `cortex move preview` shows what one would take along");
  }
  return move;
}

const aboutMove = (move: ServerMoveView) => [
  { label: "Moved to", value: move.to },
  ...(move.address && move.address !== move.to ? [{ label: "Its address", value: move.address }] : []),
  ...move.runners.map((r) => ({ label: r.name, value: runnerLine(r) })),
];

const SIGN_IN = { passkey: "a passkey", tailscale: "Tailscale" } as const;

export const cortexMoveActions = [
  action("cortex move preview", {
    async run(_args, on) {
      const sender = senderOf(on);
      return { ...currentOf(sender), preview: await sender.preview() };
    },
    text: ({ preview, ...current }) => previewText(preview, current),
  }),

  action("cortex move start", {
    async prepare(args, on): Promise<StartArgs & Settled> {
      const sender = senderOf(on);
      const { move, movedTo } = sender.current();
      if (movedTo) throw new AppError("CONFLICT", `The server moved to ${movedTo.address}. Move it from there`);
      const replace = move?.stage === "allowing" ? { id: move.id, to: move.to } : null;
      sender.checkStart(replace?.id ?? null);
      return { ...args, ...(await targetOf(args, sender)), replace };
    },
    async ask({ target, to, first, replace }, on) {
      const preview = await senderOf(on).preview();
      return {
        title: `Move Cortex to ${to}?`,
        body: lines(
          "Every board, device and machine goes there. You can keep working while images are copied, then boards are read-only while the rest goes. The copy here stays for a week, and you can move back.",
          target.kind === "address" && "You are asked once more on the new Cortex, which has to be empty.",
          first,
        ),
        facts: [
          { label: "Takes along", value: serverCounts(preview) },
          ...(target.kind === "machine" && target.signIn.kind in SIGN_IN
            ? [
                { label: "Its new address", value: target.signIn.publicUrl },
                {
                  label: "You sign in there with",
                  value: `${SIGN_IN[target.signIn.kind as keyof typeof SIGN_IN]}${target.signIn.ownerEmail ? `, as ${target.signIn.ownerEmail}` : ""}`,
                },
              ]
            : []),
          ...(replace ? [{ label: "Takes the place of", value: `the move to ${replace.to} that waits for you` }] : []),
          ...(preview.refusals.length > 0
            ? [{ label: "At work now", value: preview.refusals.map((r) => r.message).join(" ") }]
            : []),
        ],
        yes: "Move Cortex",
      };
    },
    async run({ target, first, replace }, on) {
      const { signIn, port } = on.ctx.config;
      if (!signIn) throw new AppError("NOT_FOUND", "This server doesn't move");
      const { move, allowUrl } = await senderOf(on).start(target, publicOrigin(signIn, port), replace?.id ?? null);
      return { move: shown(move), allowUrl, first, address: allowUrl !== null };
    },
    kept: (started) => ({ ...started, allowUrl: null }),
    text: ({ move, allowUrl, first, address }) =>
      lines(
        moveText(move),
        first,
        address &&
          (allowUrl
            ? `Open this in the browser you use Cortex with, within ten minutes, and say yes there:\n\n  ${allowUrl}\n`
            : "Whoever asked was given the address to allow it at. If that is lost, start the move again: it takes this one's place."),
        `\`cortex move preview\` shows how far it is. On the board it is in ${ON_THE_BOARD}, where it can be cancelled.`,
      ),
  }),

  action("cortex move finish", {
    prepare: (_args, on): { move: string } => {
      const sender = senderOf(on);
      const { id } = moveUnderWay(sender);
      sender.checkFinish(id);
      return { move: id };
    },
    ask: ({ move: id }, on) => {
      const move = moveUnderWay(senderOf(on), id);
      const problems = verifyProblems(move);
      return {
        title: `Finish the move to ${move.to}?`,
        body: lines(
          "Cortex runs there from now on. The copy here stays, read-only, for a week, and the new host can move back to it until then.",
          problems.length > 0 && `Still to check: ${problems.join(" ")}`,
        ),
        facts: aboutMove(move),
        yes: "Finish the move",
      };
    },
    run: async ({ move }, on) => shown(await senderOf(on).finish(move)),
    text: moveText,
  }),

  action("cortex move rollback", {
    prepare: (_args, on): { move: string } => {
      const sender = senderOf(on);
      const { id } = moveUnderWay(sender);
      sender.checkRollback(id);
      return { move: id };
    },
    ask: ({ move: id }, on) => {
      const move = moveUnderWay(senderOf(on), id);
      return {
        title: `Bring Cortex back here from ${move.to}?`,
        body: "Its boards run here again as they were when they moved. What was done on the new host since is lost.",
        facts: aboutMove(move),
        yes: "Roll back",
      };
    },
    run: async ({ move }, on) => shown(await senderOf(on).rollback(move)),
    text: moveText,
  }),
];
