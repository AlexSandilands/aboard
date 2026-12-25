// What the server said of its boards for one request of an agent on this machine (docs/features/fleet.md#a-machine-for-several-boards):
// found out by the front door (stores.ts), read where the tools are offered and answered (mcp/runnerTools.ts).

export interface AgentBoards {
  /** The server's boards in one line, for the instructions; missing for a tool call, which has none. */
  names?: string;
  /** What the answer to a tool call ends with: which board it is from. */
  line?: string;
}

const known = new WeakMap<Request, AgentBoards>();

/** Only while the server has several boards: until then an agent is told nothing of them. */
export const severalBoards = {
  set: (request: Request, boards: AgentBoards): void => void known.set(request, boards),
  of: (request: Request): AgentBoards | null => known.get(request) ?? null,
};
