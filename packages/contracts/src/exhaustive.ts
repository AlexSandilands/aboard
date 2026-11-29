/**
 * The `default` of a `switch` over a union that must name every member: a member without a case fails typecheck here,
 * rather than falling through to another member's behaviour (a new harness started as if it were Copilot CLI).
 */
export function assertNever(value: never, what = "value"): never {
  throw new Error(`Unhandled ${what}: ${String(value)}`);
}
