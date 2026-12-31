import {
  COMMAND_CLAIM_HEADER,
  commandAnswerPath,
  commandRunPath,
  COMMANDS_PATH,
  type CommandName,
  type CommandReply,
  type CommandRun,
  type RunCommandInput,
} from "@repo/contracts";
import { expect, vi } from "vitest";
import type { IntegrationOverrides } from "../integrations/deps.ts";
import type { Services } from "../services/types.ts";
import { boardsServer, type BoardsServer } from "./boards.ts";
import { ownFetch } from "./ownFetch.ts";
import { LOCAL_SIGN_IN } from "./serverConfig.ts";

/** What a command came to: its data and text once it is done, and else how it stands. */
export interface Ran {
  state: CommandRun["state"] | "read" | "error";
  /** Why it was refused, or failed. */
  error: string | null;
  text: string;
  data: unknown;
  run: CommandRun | null;
  /** What only the agent that ran it was given, to get what only it may have. */
  claim?: string | undefined;
}

type More = Omit<Partial<RunCommandInput>, "command" | "args">;
type Run = (command: CommandName, args?: Record<string, unknown>, more?: More) => Promise<Ran>;

export interface CommandLine {
  server: BoardsServer;
  /** The first board's. */
  services: Services;
  /** The owner's key on another computer. */
  own: Run;
  /** An agent with that key. */
  agent: Run;
  /** An agent on a joined machine, whose runner's credential its commands come with. */
  onMachine: Run;
  machineId: string;
  /** Answers a command that waits, as the owner does on the board, and says how it ended. */
  answer: (asked: Ran, yes?: boolean) => Promise<Ran>;
  /** How it stands for the owner's terminal, or for an agent with the same key, which shows the claim of `asked`. */
  look: (asked: Ran, agent?: string) => Promise<Ran>;
}

const ranOf = ({ run, result, claim }: CommandReply): Ran => ({
  state: run?.state ?? "read",
  error: run?.error ?? null,
  text: result?.text ?? "",
  data: result?.data ?? null,
  run: run ?? null,
  ...(claim ? { claim } : {}),
});

const refused = (error: string): Ran => ({ state: "error", error, text: "", data: null, run: null });

/** A whole server, and command lines that call it as they do in life. `stopServers` ends it. */
export async function commandLine(overrides: IntegrationOverrides = {}): Promise<CommandLine> {
  const server = await boardsServer({ signIn: LOCAL_SIGN_IN }, overrides);
  const { services } = server.host.contexts()[0]!;
  const key = services.devices.add({ kind: "cli", name: "laptop" });
  const machine = services.devices.add({ kind: "runner", name: "engine" });

  const call = async (token: string, path: string, json?: RunCommandInput, claim?: string): Promise<Ran> => {
    const res = await ownFetch(`${server.server.url}${path}`, {
      headers: {
        authorization: `Bearer ${token}`,
        ...(json ? { "content-type": "application/json" } : {}),
        ...(claim ? { [COMMAND_CLAIM_HEADER]: claim } : {}),
      },
      ...(json ? { method: "POST", body: JSON.stringify(json) } : {}),
    });
    const body = (await res.json()) as CommandReply & { error?: { message: string } };
    return body.error ? refused(body.error.message) : ranOf(body);
  };
  const as =
    (token: string, who: More = {}): Run =>
    (command, args = {}, more = {}) =>
      call(token, COMMANDS_PATH, { command, args, ...who, ...more });

  return {
    server,
    services,
    own: as(key.token),
    agent: as(key.token, { agent: "claude-code" }),
    // What its runner passes on, called as Cortex is: fleet/commandsFromMachine.test.ts goes through a real one.
    onMachine: async (command, args = {}, more = {}) => {
      const input = { command, args, ...more } as RunCommandInput;
      const caller = {
        agent: true,
        name: "claude-code on engine",
        deviceId: machine.device.id,
        requester: { kind: "runner", id: machine.device.id, name: "engine" },
      } as const;
      try {
        return ranOf(await server.host.commands.run(input, caller));
      } catch (error) {
        return refused((error as Error).message);
      }
    },
    machineId: machine.device.id,
    look: (asked, agent) =>
      call(
        key.token,
        `${commandRunPath(asked.run!.id)}${agent ? `?agent=${agent}` : ""}`,
        undefined,
        agent && asked.claim,
      ),
    answer: async (asked, yes = true) => {
      expect(asked).toMatchObject({ state: "waiting", error: null });
      const { id } = asked.run!;
      await server.json(commandAnswerPath(id), { method: "POST", json: { yes } });
      return vi.waitFor(async () => {
        const now = await call(key.token, commandRunPath(id));
        expect(["waiting", "running"]).not.toContain(now.state);
        return now;
      });
    },
  };
}
