/** Failures one address may have per minute before it is refused for the rest of it. */
const MAX_FAILURES_PER_MINUTE = 10;
const WINDOW_MS = 60 * 1000;

/**
 * Counts each address's recent failures, so one that guesses can't shut out the one that has it right. Everyone behind
 * a tunnel or proxy is one address. In memory: a restart forgives them all.
 */
export function createFailureLimit(now: () => Date) {
  const failures = new Map<string, number[]>();
  return {
    /** Whether `address` is refused for now. */
    exceeded(address: string | null | undefined): boolean {
      for (const [from, times] of failures) {
        const recent = times.filter((at) => at > now().getTime() - WINDOW_MS);
        if (recent.length > 0) failures.set(from, recent);
        else failures.delete(from);
      }
      return (failures.get(address ?? "")?.length ?? 0) >= MAX_FAILURES_PER_MINUTE;
    },
    /**
     * Counts one failure. Where the outcome takes a while, count it before waiting and call what this returns if it
     * went well: counted afterwards, any number of tries made at once would all get past the limit.
     */
    failed(address: string | null | undefined): () => void {
      const from = address ?? "";
      const at = now().getTime();
      failures.set(from, [...(failures.get(from) ?? []), at]);
      return () => {
        const times = failures.get(from) ?? [];
        const index = times.indexOf(at);
        if (index >= 0) failures.set(from, times.toSpliced(index, 1));
      };
    },
  };
}
export type FailureLimit = ReturnType<typeof createFailureLimit>;
