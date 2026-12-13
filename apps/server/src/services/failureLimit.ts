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
    failed(address: string | null | undefined): void {
      failures.set(address ?? "", [...(failures.get(address ?? "") ?? []), now().getTime()]);
    },
  };
}
