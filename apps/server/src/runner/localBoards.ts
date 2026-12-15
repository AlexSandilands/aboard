import {
  ApiErrorBody,
  brandEnv,
  BOARDS_PATH,
  BoardList,
  type ListedBoard,
  MachineLocalBoard,
  type CreateBoardInput,
  type UpdateBoardInput,
} from "@repo/contracts";
import type { Boards } from "../boards/types.ts";
import { AppError } from "../errors.ts";
import { messageOf } from "../integrations/util.ts";

/**
 * The boards on the machine's own computer (ADR 0038), which the server it works for lists and its owner manages: those
 * of a board server in this process (the service's local server, or the board that hosts this runner), or of the
 * desktop app's, in a process of its own. Each change goes through that server's own rules, as if its page asked.
 */
export interface LocalBoards {
  list(): Promise<MachineLocalBoard[]>;
  create(input: CreateBoardInput): Promise<void>;
  update(id: string, input: UpdateBoardInput): Promise<void>;
  archive(id: string): Promise<void>;
  restore(id: string): Promise<void>;
  /** `typed` has to be its name, which that server checks. */
  delete(id: string, typed: string): Promise<void>;
}

const reported = (board: ListedBoard): MachineLocalBoard => MachineLocalBoard.parse(board);

/** A board server in this process. */
export function boardsHere(boards: Boards): LocalBoards {
  return {
    list: async () => boards.list().map(reported),
    // A new board takes the settings of the default one, as one made on its own Boards page does from that page's.
    create: async (input) => {
      await boards.create(input, boards.defaultId());
    },
    update: async (id, input) => {
      boards.update(id, input);
    },
    archive: async (id) => {
      await boards.archive(id);
    },
    restore: async (id) => {
      await boards.restore(id);
    },
    delete: (id, typed) => boards.delete(id, typed),
  };
}

const ANSWER_MS = 30_000;

/**
 * A board server in another process on this computer, at `url`: the desktop app's. Its writes take a page's `Origin`,
 * the server's own, which is what it lets manage boards; nothing but this computer reaches that address. One started with
 * a token asks for it too: the runner's own, when it was started with the same one.
 */
export function boardsAt(url: string, token: string | null, fetchImpl: typeof fetch = fetch): LocalBoards {
  const call = async (path: string, method = "GET", body?: unknown): Promise<unknown> => {
    let res: Response;
    try {
      res = await fetchImpl(`${url}${path}`, {
        method,
        headers: {
          origin: new URL(url).origin,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(ANSWER_MS),
      });
    } catch (error) {
      throw new AppError("CONFLICT", `The board server on this computer didn't answer: ${messageOf(error)}`);
    }
    const json: unknown = res.status === 204 ? null : await res.json().catch(() => null);
    if (!res.ok) {
      const refused = ApiErrorBody.safeParse(json);
      if (res.status === 401) {
        throw new AppError(
          "CONFLICT",
          `The board server on this computer was started with a token, and this machine ${token ? "has another" : "has none"}: start it with the same ${brandEnv("TOKEN")}`,
        );
      }
      if (refused.success) throw new AppError(refused.data.error.code, refused.data.error.message);
      throw new AppError("CONFLICT", `The board server on this computer answered ${res.status}`);
    }
    return json;
  };
  const one = (id: string) => `${BOARDS_PATH}/${encodeURIComponent(id)}`;
  return {
    list: async () => BoardList.parse(await call(BOARDS_PATH)).boards.map(reported),
    create: async (input) => {
      await call(BOARDS_PATH, "POST", input);
    },
    update: async (id, input) => {
      await call(one(id), "PATCH", input);
    },
    archive: async (id) => {
      await call(`${one(id)}/archive`, "POST");
    },
    restore: async (id) => {
      await call(`${one(id)}/restore`, "POST");
    },
    delete: async (id, typed) => {
      await call(one(id), "DELETE", { name: typed });
    },
  };
}
