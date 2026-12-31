import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  BRAND,
  CLI_CODE_MS,
  CLI_CODE_POLL_MS,
  CLI_SIGN_IN_CODE_PATH,
  CLI_SIGN_IN_PATH,
  CLI_SIGN_IN_TOKEN_PATH,
  CliCode,
  CliKeyReply,
  type CliCodeInput,
  type CliKeyInput,
} from "@repo/contracts";
import { z } from "zod";
import { CliError, EXIT, pause, type Cli } from "./cli.ts";
import { unreachable, whyOf } from "./client.ts";

// Signing this computer in (docs/features/cli.md#signing-in). The secret stays here; Cortex sees its hash first, and the
// secret itself only as it hands over the key, so what a browser or a log sees on the way is worth nothing.

export type SignedIn = Extract<CliKeyReply, { state: "signed-in" }>;

const random = () => randomBytes(32).toString("base64url");
const hashOf = (secret: string) => createHash("sha256").update(secret).digest("base64url");

const refused = (why: string) => new CliError(`Not signed in: ${why}`, { code: "REFUSED" });
const interrupted = () => new CliError("Not signed in: stopped", { exit: EXIT.interrupted, code: "INTERRUPTED" });

async function post(cli: Cli, url: string, path: string, json: unknown): Promise<unknown> {
  let res: Response;
  try {
    res = await cli.fetch(`${url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(json),
      redirect: "manual",
      signal: AbortSignal.any([AbortSignal.timeout(30_000), cli.interrupted]),
    });
  } catch (error) {
    if (cli.interrupted.aborted) throw interrupted();
    throw unreachable(url, whyOf(error));
  }
  const body: unknown = await res.json().catch(() => null);
  if (res.ok) return body;
  const said = z.object({ error: z.string() }).safeParse(body);
  throw refused(
    said.success ? said.data.error : `${url} answered ${res.status}. It may be too old for this. Update Cortex first`,
  );
}

const trade = async (cli: Cli, url: string, input: CliKeyInput): Promise<CliKeyReply> => {
  const reply = CliKeyReply.safeParse(await post(cli, url, CLI_SIGN_IN_TOKEN_PATH, input));
  if (!reply.success) throw refused("Cortex's answer isn't one this version reads. Update the command line");
  return reply.data;
};

const page = (title: string, text: string) =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>` +
  `<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:26rem;margin:20vh auto;padding:0 1.5rem}h1{font-size:1.25rem}</style>` +
  `<h1>${title}</h1><p>${text}</p></html>`;

/** Listens on this computer for the answer that the browser brings back, and nothing else. */
async function listen(state: string): Promise<{ port: number; answer: Promise<string | null>; close: () => void }> {
  let settle: (code: string | null) => void;
  const answer = new Promise<string | null>((resolve) => (settle = resolve));
  const server: Server = createServer((req, res) => {
    const { port } = server.address() as AddressInfo;
    const { pathname, searchParams } = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    // A page elsewhere can send requests here, but not know the state, nor reach it by a name of its own.
    const ours = req.method === "GET" && pathname === "/" && req.headers.host === `127.0.0.1:${port}`;
    if (!ours || searchParams.get("state") !== state) {
      res.writeHead(404, { "content-type": "text/plain" }).end("Not here");
      return;
    }
    const code = searchParams.get("code");
    res
      .writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        connection: "close",
      })
      .end(
        code
          ? page("Allowed", "Go back to your terminal, which finishes signing in. You can close this page.")
          : page("Not signed in", "The command line got nothing. You can close this page."),
      );
    settle(code);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    answer,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

/** The first of these to come: the answer, Ctrl-C, or the end of the time there is. */
async function within<T>(cli: Cli, answer: Promise<T>): Promise<T> {
  const over = new AbortController();
  try {
    return await Promise.race([
      answer,
      pause(CLI_CODE_MS, AbortSignal.any([cli.interrupted, over.signal])).then(() => {
        throw cli.interrupted.aborted ? interrupted() : refused("nobody answered in ten minutes");
      }),
    ]);
  } finally {
    over.abort();
  }
}

async function withBrowser(cli: Cli, url: string): Promise<SignedIn | null> {
  const [secret, state] = [random(), random()];
  const here = await listen(state);
  try {
    const query = new URLSearchParams({
      challenge: hashOf(secret),
      port: String(here.port),
      state,
      computer: cli.computer,
    });
    const address = `${url}${CLI_SIGN_IN_PATH}?${query.toString()}`;
    if (!(await cli.browse(address))) return null;
    cli.say(`Allow it in your browser. If no page opened, open this one on this computer:\n${address}`);
    const code = await within(cli, here.answer);
    if (!code) throw refused("you cancelled it");
    const reply = await trade(cli, url, { secret, code });
    if (reply.state === "signed-in") return reply;
    throw refused(reply.state === "refused" ? reply.why : "Cortex still waits for an answer");
  } finally {
    here.close();
  }
}

async function withCode(cli: Cli, url: string): Promise<SignedIn> {
  const secret = random();
  const input: CliCodeInput = { challenge: hashOf(secret), computer: cli.computer };
  const asked = CliCode.safeParse(await post(cli, url, CLI_SIGN_IN_CODE_PATH, input));
  if (!asked.success) throw refused("Cortex's answer isn't one this version reads. Update the command line");
  cli.say(
    `On a device where you are signed in to ${BRAND.name}, open:\n\n  ${asked.data.url}\n\nand type this code:\n\n  ${asked.data.code}\n`,
  );
  cli.say("Waiting. The code is good for ten minutes.");
  const until = Date.now() + CLI_CODE_MS + CLI_CODE_POLL_MS;
  while (Date.now() < until) {
    await pause(CLI_CODE_POLL_MS, cli.interrupted);
    if (cli.interrupted.aborted) throw interrupted();
    const reply = await trade(cli, url, { secret });
    if (reply.state === "signed-in") return reply;
    if (reply.state === "refused") throw refused(reply.why);
  }
  throw refused("nobody typed the code in time");
}

/** Signs this computer in to the Cortex at `url`, with the browser here or a code to type on another device. */
export const signIn = async (cli: Cli, url: string, byCode: boolean): Promise<SignedIn> =>
  (byCode ? null : await withBrowser(cli, url)) ?? withCode(cli, url);
