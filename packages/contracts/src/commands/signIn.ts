import { z } from "zod";

// How a computer's command line signs in (docs/features/cli.md, ADR 0061). It makes a secret and shows Cortex only its
// hash. Then either:
//
// - With a browser on the same computer: it opens `CLI_SIGN_IN_PATH` there, and listens on 127.0.0.1 for the code that the
//   owner's yes sends back.
// - Without one: it asks for a code (`CLI_SIGN_IN_CODE_PATH`), which the owner types on that page on another device.
//
// Either way it trades the secret at `CLI_SIGN_IN_TOKEN_PATH` for a key of its own.

/** GET: the question to the owner, at a browser that can manage Cortex. POST: their answer. */
export const CLI_SIGN_IN_PATH = "/auth/cli";
/** POST `CliCodeInput`: a code to type. GET, in a browser: the page it is typed on. */
export const CLI_SIGN_IN_CODE_PATH = "/auth/cli/code";
/** POST `CliKeyInput`: the key, or whether the owner has answered yet (`CliKeyReply`). */
export const CLI_SIGN_IN_TOKEN_PATH = "/auth/cli/token";

/** How long a code to type is good for. */
export const CLI_CODE_MS = 10 * 60_000;
/** How long the yes is, once given: the command line is waiting for it. */
export const CLI_YES_MS = 60_000;
/** How often a command line asks whether its code was typed. */
export const CLI_CODE_POLL_MS = 2_000;

/** 32 random bytes, or the SHA-256 of a secret: base64url. */
const Base64Url43 = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/** The computer's name, which its key is named after. */
const ComputerName = z.string().trim().min(1).max(60);

/** The query of `GET CLI_SIGN_IN_PATH`, and the fields of its form. */
export const CliSignInRequest = z.object({
  challenge: Base64Url43,
  /** Where the command line listens on 127.0.0.1. Only that address is ever sent to. */
  port: z.coerce.number().int().min(1024).max(65_535),
  /** Echoed back, so that an answer to something else is ignored. */
  state: Base64Url43,
  computer: ComputerName,
});
export type CliSignInRequest = z.infer<typeof CliSignInRequest>;

export const CliCodeInput = z.object({ challenge: Base64Url43, computer: ComputerName });
export type CliCodeInput = z.infer<typeof CliCodeInput>;

export const CliCode = z.object({
  /** `K7QM-2XPD`, as it is typed. */
  code: z.string(),
  /** The page it is typed on. */
  url: z.string(),
  expiresAt: z.string(),
});
export type CliCode = z.infer<typeof CliCode>;

/** `code` is the one the browser brought back; without it, the one that was typed is found by the secret. */
export const CliKeyInput = z.object({ secret: Base64Url43, code: z.string().min(1).max(100).optional() });
export type CliKeyInput = z.infer<typeof CliKeyInput>;

export const CliKeyReply = z.discriminatedUnion("state", [
  z.object({ state: z.literal("waiting") }),
  /** The owner said no, or nobody answered in time. */
  z.object({ state: z.literal("refused"), why: z.string() }),
  z.object({
    state: z.literal("signed-in"),
    /** The key. It is given once. */
    key: z.string(),
    device: z.object({ id: z.string(), name: z.string() }),
    /** Cortex's own address, which may be another than the one it was reached at. */
    server: z.string(),
  }),
]);
export type CliKeyReply = z.infer<typeof CliKeyReply>;
