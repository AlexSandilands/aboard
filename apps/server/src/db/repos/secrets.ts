import type { Sql } from "./sql.ts";

/** Typed access to secrets: values only services/access/secrets.ts can open. */
export function createSecretsRepo(sql: Sql) {
  return {
    get(name: string): string | null {
      return sql.get<{ sealed: string }>("SELECT sealed FROM secrets WHERE name = ?", name)?.sealed ?? null;
    },
    set(name: string, sealed: string, createdAt: string): void {
      sql.run(
        `INSERT INTO secrets (name, sealed, created_at) VALUES (?, ?, ?)
         ON CONFLICT (name) DO UPDATE SET sealed = excluded.sealed, created_at = excluded.created_at`,
        name,
        sealed,
        createdAt,
      );
    },
    /** Every secret's name, for a server move to carry them over (ADR 0043). */
    names(): string[] {
      return sql.all<{ name: string }>("SELECT name FROM secrets ORDER BY name").map((row) => row.name);
    },
    remove(name: string): void {
      sql.run("DELETE FROM secrets WHERE name = ?", name);
    },
  };
}
export type SecretsRepo = ReturnType<typeof createSecretsRepo>;
