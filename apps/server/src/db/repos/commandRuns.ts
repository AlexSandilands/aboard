import type { CommandAsker, CommandQuestion, CommandResult, CommandRunState, Requester } from "@repo/contracts";
import type { Sql } from "./sql.ts";

// The commands that changed something, or wait for the owner's yes to (ADR 0061), in the server's database.

export interface CommandRunRecord {
  id: string;
  command: string;
  /** As they were given, long texts cut short: what the record shows. */
  args: Record<string, unknown>;
  /** What runs after a yes: whole, with what they name settled. Null once it ended. */
  settled: Record<string, unknown> | null;
  board: { id: string; name: string } | null;
  by: CommandAsker;
  /** The credential it came with; null for a caller that needed none. */
  deviceId: string | null;
  /** The SHA-256 of what the agent that ran it has to show for what only it is given. Null where nothing is. */
  claimHash: string | null;
  requester: Requester;
  state: CommandRunState;
  question: CommandQuestion | null;
  createdAt: string;
  expiresAt: string | null;
  answeredAt: string | null;
  answeredBy: string | null;
  endedAt: string | null;
  error: string | null;
  result: CommandResult | null;
}

interface Row {
  id: string;
  command: string;
  args_json: string;
  settled_json: string | null;
  board_id: string | null;
  board_name: string | null;
  by_agent: number;
  by_name: string;
  by_device: string | null;
  claim_hash: string | null;
  requester_json: string;
  state: string;
  question_json: string | null;
  created_at: string;
  expires_at: string | null;
  answered_at: string | null;
  answered_by: string | null;
  ended_at: string | null;
  error: string | null;
  result_json: string | null;
}

const parsed = (json: string | null): unknown => (json === null ? null : JSON.parse(json));

const recordOf = (r: Row): CommandRunRecord => ({
  id: r.id,
  command: r.command,
  args: JSON.parse(r.args_json) as Record<string, unknown>,
  settled: parsed(r.settled_json) as CommandRunRecord["settled"],
  board: r.board_id === null ? null : { id: r.board_id, name: r.board_name ?? r.board_id },
  by: { agent: r.by_agent === 1, name: r.by_name },
  deviceId: r.by_device,
  claimHash: r.claim_hash,
  requester: JSON.parse(r.requester_json) as Requester,
  state: r.state as CommandRunState,
  question: parsed(r.question_json) as CommandQuestion | null,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  answeredAt: r.answered_at,
  answeredBy: r.answered_by,
  endedAt: r.ended_at,
  error: r.error,
  result: parsed(r.result_json) as CommandResult | null,
});

export function createCommandRunsRepo(sql: Sql) {
  const list = (where: string, ...params: Array<string | number | null>): CommandRunRecord[] =>
    sql.all<Row>(`SELECT * FROM command_runs ${where}`, ...params).map(recordOf);
  return {
    get(id: string): CommandRunRecord | null {
      const row = sql.get<Row>("SELECT * FROM command_runs WHERE id = ?", id);
      return row ? recordOf(row) : null;
    },
    add(r: CommandRunRecord): void {
      sql.insert("command_runs", {
        id: r.id,
        command: r.command,
        args_json: JSON.stringify(r.args),
        settled_json: r.settled ? JSON.stringify(r.settled) : null,
        board_id: r.board?.id ?? null,
        board_name: r.board?.name ?? null,
        by_agent: r.by.agent ? 1 : 0,
        by_name: r.by.name,
        by_device: r.deviceId,
        claim_hash: r.claimHash,
        requester_json: JSON.stringify(r.requester),
        state: r.state,
        question_json: r.question ? JSON.stringify(r.question) : null,
        created_at: r.createdAt,
        expires_at: r.expiresAt,
        answered_at: r.answeredAt,
        answered_by: r.answeredBy,
        ended_at: r.endedAt,
        error: r.error,
        result_json: r.result ? JSON.stringify(r.result) : null,
      });
    },
    answered(id: string, state: CommandRunState, at: string, by: string): void {
      sql.run("UPDATE command_runs SET state = ?, answered_at = ?, answered_by = ? WHERE id = ?", state, at, by, id);
    },
    ended(
      id: string,
      end: {
        state: CommandRunState;
        at: string;
        error?: string | null;
        result?: CommandResult | null;
        /** What was asked, with what was done in the end. Null leaves it as it is. */
        question?: CommandQuestion | null;
      },
    ): void {
      sql.run(
        `UPDATE command_runs SET state = ?, ended_at = ?, settled_json = NULL, error = ?, result_json = ?,
         question_json = COALESCE(?, question_json) WHERE id = ?`,
        end.state,
        end.at,
        end.error ?? null,
        end.result ? JSON.stringify(end.result) : null,
        end.question ? JSON.stringify(end.question) : null,
        id,
      );
    },
    /** Those that wait for a yes, oldest first. */
    waiting: (): CommandRunRecord[] => list("WHERE state = 'waiting' ORDER BY created_at, rowid"),
    running: (): CommandRunRecord[] => list("WHERE state = 'running' ORDER BY created_at, rowid"),
    /**
     * Newest first. `prefix`: only commands that start with it. `asked`: only those that waited for a yes and don't any
     * more. `only`: only what agents ran with that credential.
     */
    latest({
      limit,
      prefix = "",
      state = null,
      asked = false,
      only,
    }: {
      limit: number;
      prefix?: string;
      state?: CommandRunState | null;
      asked?: boolean;
      only?: { deviceId: string | null } | undefined;
    }): CommandRunRecord[] {
      const start = prefix.toLowerCase();
      const where = ["substr(command, 1, ?) = ?"];
      const params: Array<string | number | null> = [start.length, start];
      if (state) {
        where.push("state = ?");
        params.push(state);
      }
      if (asked) where.push("question_json IS NOT NULL AND state <> 'waiting'");
      if (only) {
        where.push("by_agent = 1 AND by_device IS ?");
        params.push(only.deviceId);
      }
      return list(`WHERE ${where.join(" AND ")} ORDER BY created_at DESC, rowid DESC LIMIT ?`, ...params, limit);
    },
    /** Forgets what those that ended before `resultsBefore` gave, and all of those before `before` or past the newest `keep`. */
    prune({ resultsBefore, before, keep }: { resultsBefore: string; before: string; keep: number }): void {
      sql.run(
        "UPDATE command_runs SET result_json = NULL WHERE result_json IS NOT NULL AND ended_at < ?",
        resultsBefore,
      );
      sql.run("DELETE FROM command_runs WHERE ended_at < ?", before);
      sql.run(
        "DELETE FROM command_runs WHERE ended_at IS NOT NULL AND rowid NOT IN (SELECT rowid FROM command_runs ORDER BY rowid DESC LIMIT ?)",
        keep,
      );
    },
  };
}
export type CommandRunsRepo = ReturnType<typeof createCommandRunsRepo>;
