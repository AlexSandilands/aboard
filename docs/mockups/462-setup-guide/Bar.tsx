// The mockup's own bar: which version, which names, and what is on the made-up computer. Not part of the design.
import { type ReactNode, useState } from "react";
import { useTheme } from "~/hooks/useTheme";
import { autosOf } from "./steps";
import { type Facts, type Mock, NAMES, restart, setMock, useMock } from "./state";

const BOTH = { "claude-code": true, codex: true, antigravity: false };
// The skipped states need a computer they can happen on, and the bar then shows that.
const SOME_SKIPPED: Partial<Mock> = {
  path: "sail",
  projects: ["storefront"],
  connected: BOTH,
  autos: autosOf("hands_off"),
  marks: { agents: "done", github: "skipped", project: "done", sail: "done", backup: "skipped" },
};
const someSkipped = (): Partial<Mock> => ({
  ...SOME_SKIPPED,
  facts: { ...useMock.getState().facts, agents: true, gh: false },
});

const JUMPS: Record<string, { label: string; to: () => Partial<Mock> }> = {
  settings: { label: "Settings, nothing set up", to: () => ({ guide: null, settings: "general" }) },
  skipped: {
    label: "Settings, some skipped",
    to: () => ({
      ...someSkipped(),
      guide: null,
      settings: "general",
    }),
  },
  end: {
    label: "The end, some skipped",
    to: () => ({
      ...someSkipped(),
      item: "end",
      ...(useMock.getState().version === "window" ? { guide: { at: "end" } } : {}),
    }),
  },
  me: {
    label: "The end, first path",
    to: () => ({
      path: "me",
      connected: BOTH,
      facts: { ...useMock.getState().facts, agents: true },
      marks: { agents: "done", backup: "done" },
      repository: "github.com/robin-hale/board-backup",
      item: "end",
      ...(useMock.getState().version === "window" ? { guide: { at: "end" } } : {}),
    }),
  },
};

export function Bar() {
  const { version, names, facts } = useMock();
  const { resolvedTheme, setTheme } = useTheme();
  const [more, setMore] = useState(false);
  const fact = (key: keyof Facts, label: string, yes: string, no: string) => (
    <Set
      label={label}
      value={facts[key]}
      options={[
        [true, yes],
        [false, no],
      ]}
      onPick={(value) => restart({ facts: { ...facts, [key]: value } })}
    />
  );
  return (
    <div role="region" aria-label="Mockup controls" className="mock-bar relative z-50 shrink-0 px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <strong className="max-sm:hidden">MOCKUP #462</strong>
        <Set
          label="Version"
          value={version}
          options={[
            ["window", "1 One at a time"],
            ["board", "2 List on the board"],
          ]}
          onPick={(next) => restart({ version: next })}
        />
        <button type="button" className="mock-one sm:hidden" aria-expanded={more} onClick={() => setMore(!more)}>
          {more ? "Less" : "More"}
        </button>
        <div className={more ? "contents" : "contents max-sm:hidden"}>
          <Set
            label="Names"
            value={names}
            options={NAMES.map(({ me, sail }, index) => [index as 0 | 1 | 2, `${me} / ${sail}`])}
            onPick={(next) => setMock({ names: next })}
          />
          <Set
            label="Theme"
            value={resolvedTheme}
            options={[
              ["dark", "Dark"],
              ["light", "Light"],
            ]}
            onPick={setTheme}
          />
        </div>
      </div>
      <div className={`mt-2 flex flex-wrap items-center gap-x-4 gap-y-2 ${more ? "" : "max-sm:hidden"}`}>
        <select
          aria-label="Go to"
          value=""
          onChange={(event) => {
            const jump = JUMPS[event.target.value];
            if (jump) {
              restart();
              setMock(jump.to());
            }
          }}
        >
          <option value="">Go to…</option>
          {Object.entries(JUMPS).map(([key, { label }]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
        <button type="button" className="mock-one" onClick={() => restart()}>
          Start over
        </button>
        <span className="opacity-70">Starts over with:</span>
        {fact("agents", "Agents", "found", "none")}
        {fact("t3", "T3 Code", "running", "no")}
        {fact("gh", "gh", "signed in", "signed out")}
        {fact("oldBoards", "Old backup", "yes", "no")}
      </div>
    </div>
  );
}

function Set<T extends string | number | boolean>({
  label,
  value,
  options,
  onPick,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<readonly [T, ReactNode]>;
  onPick: (value: T) => void;
}) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className={label === "Version" ? "max-sm:hidden" : undefined}>{label}</span>
      <span role="group" aria-label={label} className="mock-set">
        {options.map(([option, name]) => (
          <button key={String(option)} type="button" aria-pressed={option === value} onClick={() => onPick(option)}>
            {name}
          </button>
        ))}
      </span>
    </span>
  );
}
