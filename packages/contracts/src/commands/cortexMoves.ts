import { z } from "zod";
import { command } from "./define.ts";

// Moving the whole server (docs/features/server-moves.md). Trying again, cancelling and the one-time links are the
// board's: a move under way shows there with its buttons.

export const CORTEX_MOVE_COMMANDS = [
  command({
    name: "cortex move preview",
    group: "cortex",
    summary: "Show what a move of the server takes along, where it can go, and how one under way is doing",
    keywords: ["migrate", "status", "host"],
  }),
  command({
    name: "cortex move start",
    group: "cortex",
    summary: "Move Cortex, with every board, device and machine, to another host",
    details:
      "To a machine that has joined, to an empty Cortex you installed (`--to`), or back to the host it came from (`--back`). Boards stay open while images are copied, then are read-only for the rest. The copy here stays for a week. OpenID Connect and WorkOS sign-in need a secret, so start a move to those on the board.",
    keywords: ["migrate", "host"],
    examples: [
      { run: "cortex move start --machine engine", does: "To engine, signing in with a passkey at its tailnet name" },
      { run: "cortex move start --to https://cortex.example.com", does: "To a Cortex you just installed" },
      { run: "cortex move start --back", does: "Back to where it was, within a week" },
    ],
    input: {
      machine: z.string().trim().min(1).max(100).optional().describe("The joined machine that is to run it."),
      url: z.string().trim().min(1).max(300).optional().describe("The address of an empty Cortex you installed."),
      back: z.boolean().optional().describe("Move back to the host it came from."),
      signIn: z
        .enum(["passkey", "tailscale"])
        .optional()
        .describe("With --machine: how you sign in there. A passkey unless set."),
      address: z
        .string()
        .trim()
        .min(1)
        .max(300)
        .optional()
        .describe("With --machine: the https address browsers open it at. Its tailnet name unless set."),
      email: z
        .string()
        .trim()
        .min(1)
        .max(300)
        .optional()
        .describe("With --sign-in tailscale: the email of your login."),
    },
    flags: { machine: { value: "machine" }, url: { name: "to", value: "address" } },
    right: "alwaysAsks",
    changes: true,
  }),
  command({
    name: "cortex move finish",
    group: "cortex",
    summary: "Finish a move once Cortex works on its new host",
    details: "The copy here stays, read-only, for a week. Until this, `cortex move rollback` brings the server back.",
    keywords: ["complete", "confirm"],
    right: "alwaysAsks",
    changes: true,
  }),
  command({
    name: "cortex move rollback",
    group: "cortex",
    summary: "Bring the server back here from the host it just moved to",
    details: "Only before the move is finished. What was done on the new host is lost.",
    keywords: ["undo", "revert"],
    right: "alwaysAsks",
    changes: true,
  }),
] as const;
