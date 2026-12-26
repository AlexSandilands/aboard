// Switching several automations on at once: the count over the list with Turn on all…, the first-time card while
// nothing is on, and the window both open, where everything that isn't live is ticked.
import { AUTOMATION_SET_IDS, AUTOMATION_SETS, SAIL_MERGE_EPIC_PRS, whereInput, type SailOnMode } from "@repo/contracts";
import { useState } from "react";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { SettingsGroup } from "~/components/settings/shell/settingsLayout";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import { useTurnOnAutomations } from "~/state/mutations";
import { useBoard, useSailModes, useSailOverview } from "~/state/queries";
import type { ListedAutomation } from "./AutomationsSplit";
import { groupAutomations } from "./automationList.logic";
import {
  notLive,
  onCounts,
  pickedKeys,
  TURN_ON_PICKS,
  turnOnDetail,
  turnOnWrites,
  type TurnOnPick,
} from "./turnOn.logic";
import { whereScopes } from "./where.logic";

/** Over the list: how many are on, and the way to switch on the rest at once. */
export function TurnOnBar({ items }: { items: readonly ListedAutomation[] }) {
  const [open, setOpen] = useState(false);
  const { on, preview } = onCounts(items);
  return (
    <div className="flex min-h-11 items-center justify-between gap-2 py-2 ps-3 pe-2 sm:ps-4 sm:pe-3">
      <span className="min-w-0 truncate text-xs text-muted-foreground tabular-nums">
        {on} on{preview > 0 ? <span className="text-warning-foreground"> · {preview} in Preview</span> : null}
      </span>
      {pickedKeys("all", items).length > 0 ? (
        <EditingControls needsManage>
          <Button size="xs" variant="outline" onClick={() => setOpen(true)}>
            Turn on all…
          </Button>
        </EditingControls>
      ) : null}
      {open ? <TurnOnWindow items={items} first="all" onClose={() => setOpen(false)} /> : null}
    </div>
  );
}

/** Sail's empty state: nothing is on yet, so it opens the same window with a set ticked. */
export function TurnOnFirst({ items }: { items: readonly ListedAutomation[] }) {
  const [open, setOpen] = useState<TurnOnPick | null>(null);
  return (
    <SettingsGroup className="@container space-y-3 px-3 py-3 sm:px-4 [&>*+*]:border-t-0">
      <div>
        <h3 className="text-sm font-medium text-foreground">Turn on Sail</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Pick how much it does. You see the list before anything is switched on.
        </p>
      </div>
      <EditingControls needsManage className="grid gap-2 @min-[34rem]:grid-cols-2">
        {AUTOMATION_SET_IDS.map((id) => (
          <button
            key={id}
            type="button"
            className="flex cursor-pointer flex-col items-start gap-1 rounded-lg border border-border/60 p-3 text-left transition-colors outline-none hover:border-border hover:bg-accent/30 focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setOpen(id)}
          >
            <span className="text-sm font-medium text-foreground">{AUTOMATION_SETS[id].label}</span>
            <span className="text-xs leading-snug text-muted-foreground">{AUTOMATION_SETS[id].blurb}</span>
          </button>
        ))}
      </EditingControls>
      {open ? <TurnOnWindow items={items} first={open} onClose={() => setOpen(null)} /> : null}
    </SettingsGroup>
  );
}

function TurnOnWindow({
  items,
  first,
  onClose,
}: {
  items: readonly ListedAutomation[];
  first: TurnOnPick;
  onClose: () => void;
}) {
  const [ticked, setTicked] = useState<ReadonlySet<string>>(() => new Set(pickedKeys(first, items)));
  const engine = useSailOverview().data?.engine;
  const modes = useSailModes().data;
  const board = useBoard().data;
  const turnOn = useTurnOnAutomations();
  const can = pickedKeys("all", items);
  // One switched on elsewhere while the window is open has left the list, and its tick with it.
  const keys = can.filter((key) => ticked.has(key));
  const picks = TURN_ON_PICKS.map((p) => ({ ...p, keys: pickedKeys(p.value, items) })).filter((p) => p.keys.length > 0);
  const same = picks.find((p) => p.keys.length === keys.length && p.keys.every((k) => ticked.has(k)))?.value;
  const toggle = (key: string) => {
    const next = new Set(ticked);
    if (!next.delete(key)) next.add(key);
    setTicked(next);
  };
  const apply = (mode: SailOnMode) => {
    if (!modes) return;
    const changes = items
      .filter((i) => keys.includes(i.automation.key))
      .flatMap(({ automation }) => {
        const scopes = whereScopes(board, automation.epicScope);
        if (!scopes) return [];
        const input = whereInput(modes, automation.key, scopes.projects, scopes.epics);
        return [{ automation: automation.key, title: automation.title, writes: turnOnWrites(input, mode) }];
      });
    turnOn.mutate({ changes, mode }, { onSuccess: onClose });
  };
  const applying = turnOn.isPending ? turnOn.variables.mode : null;
  const waiting = keys.length === 0 || !modes || !board;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Turn on automations</DialogTitle>
          <DialogDescription>
            What's ticked starts working right away, in every project that hasn't switched it off.
            {engine
              ? ` At most ${engine.maxConcurrent} at a time, and one that fails three times in a row pauses itself.`
              : ""}
          </DialogDescription>
          <ToggleGroup
            aria-label="Tick a set"
            className="mt-1 max-w-full flex-wrap"
            value={same ? [same] : []}
            onValueChange={(next) => {
              const pick = picks.find((p) => p.value === next[0]);
              if (pick) setTicked(new Set(pick.keys));
            }}
          >
            {picks.map((p) => (
              <Toggle key={p.value} value={p.value}>
                {p.label}
              </Toggle>
            ))}
          </ToggleGroup>
        </DialogHeader>
        <DialogPanel className="space-y-4">
          {groupAutomations(notLive(items)).map((group) => (
            <section key={group.group} aria-label={group.label} className="space-y-1.5">
              <h3 className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">{group.label}</h3>
              <div className="divide-y divide-border/50 overflow-hidden rounded-lg border border-border/60">
                {group.items.map((item) => (
                  <TurnOnRow
                    key={item.automation.key}
                    item={item}
                    ticked={ticked.has(item.automation.key)}
                    onToggle={() => toggle(item.automation.key)}
                  />
                ))}
              </div>
            </section>
          ))}
        </DialogPanel>
        <DialogFooter>
          <Button
            variant="ghost"
            busy={applying === "preview"}
            disabled={waiting || applying !== null}
            onClick={() => apply("preview")}
          >
            Start in Preview instead
          </Button>
          <Button busy={applying === "on"} disabled={waiting || applying !== null} onClick={() => apply("on")}>
            Turn on {keys.length}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function TurnOnRow({ item, ticked, onToggle }: { item: ListedAutomation; ticked: boolean; onToggle: () => void }) {
  const { automation, entry } = item;
  const { blocked } = automation;
  const mark = blocked
    ? "Can't start yet"
    : automation.key === SAIL_MERGE_EPIC_PRS
      ? "Merges PRs"
      : automation.needsAgent
        ? "Starts agents"
        : null;
  return (
    <label
      className={cn(
        "flex items-start gap-3 px-3 py-2.5 transition-colors",
        blocked ? "opacity-64" : "cursor-pointer hover:bg-muted/25",
      )}
    >
      <input
        type="checkbox"
        className="mt-0.5 size-4 shrink-0 accent-primary"
        checked={ticked && !blocked}
        disabled={Boolean(blocked)}
        onChange={onToggle}
      />
      <span className="min-w-0 flex-1">
        <span className="block text-sm text-foreground">{automation.title}</span>
        <span className="line-clamp-2 text-xs text-muted-foreground">
          {blocked ? blocked.replace(/\.?$/, ".") : turnOnDetail(item)}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-1.5">
        {entry.mode === "preview" ? (
          <Badge variant="warning" size="sm">
            In Preview
          </Badge>
        ) : null}
        {mark ? (
          <Badge variant="outline" size="sm">
            {mark}
          </Badge>
        ) : null}
      </span>
    </label>
  );
}
