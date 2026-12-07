import type { LimitWindow, ProviderLimits } from "@repo/contracts";

// What the sandbox's Stats page shows for plan limits (PUT /api/demo/provider-limits), since it reads no real CLI's
// login: every provider read, with a window close to its limit, one not started and one model group's own.

const H = 3_600_000;

export function demoProviderLimits(now: number): ProviderLimits[] {
  const checkedAt = new Date(now - 2 * 60_000).toISOString();
  const at = (ms: number) => new Date(now + ms).toISOString();
  const w = (
    id: string,
    kind: LimitWindow["kind"],
    label: string,
    usedPercent: number,
    resetsIn: number | null,
    extra: Partial<LimitWindow> = {},
  ): LimitWindow => ({
    id,
    kind,
    label,
    group: null,
    usedPercent,
    resetsAt: resetsIn === null ? null : at(resetsIn),
    note: null,
    ...extra,
  });
  return [
    {
      provider: "claude-code",
      status: "ok",
      message: null,
      checkedAt,
      windows: [
        w("five_hour", "session", "5-hour", 34, 2 * H + 41 * 60_000),
        w("seven_day", "weekly", "Weekly", 61, 59 * H),
        w("seven_day_opus", "weekly", "Weekly Opus", 78, 59 * H),
        w("extra_usage", "monthly", "Extra usage", 24.8, null, { note: "$12.40 of $50.00" }),
      ],
    },
    {
      provider: "codex",
      status: "ok",
      message: null,
      checkedAt,
      windows: [
        w("primary", "session", "5-hour", 12, 3 * H + 50 * 60_000),
        w("secondary", "weekly", "Weekly", 93, 122 * H),
      ],
    },
    {
      provider: "antigravity",
      status: "ok",
      message: null,
      checkedAt,
      windows: [
        w("gemini-5h", "session", "5-hour", 8, 4 * H + 5 * 60_000, { group: "Gemini Models" }),
        w("gemini-weekly", "weekly", "Weekly", 23, 144 * H, { group: "Gemini Models" }),
        w("3p-5h", "session", "5-hour", 0, null, { group: "Claude and GPT models" }),
        w("3p-weekly", "weekly", "Weekly", 5, 147 * H, { group: "Claude and GPT models" }),
      ],
    },
  ];
}
