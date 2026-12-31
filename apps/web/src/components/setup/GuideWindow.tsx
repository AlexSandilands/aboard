// The setup guide (docs/features/setup-guide.md): a window over the board, one screen at a time. A script of its own.
import type { AppSettings, SetupFrom, SetupStatus } from "@repo/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import { XIcon } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AppRouteModal, closeAppWindow } from "~/components/layout/AppRouteModal";
import { OfflineBanner } from "~/components/layout/OfflineBanner";
import { ArchivedBanner } from "~/components/boards/ArchivedBanner";
import { ManageNotice } from "~/components/settings/shell/ManageNotice";
import { useLeaveWindow, useOpenSettings } from "~/components/settings/shell/settingsNavigation";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import { useConnection } from "~/state/connection";
import { useManageState, useSettingsSelect } from "~/state/queries";
import { queryKeys } from "~/state/queryKeys";
import { useSetupStatus } from "~/state/setup";
import { AgentsStep } from "./AgentsStep";
import { Choose } from "./Choose";
import { End } from "./End";
import { GithubStep } from "./GithubStep";
import { type Guide, GuideContext, useGuide } from "./guide";
import { ProjectsStep } from "./ProjectsStep";
import { SailStep } from "./SailStep";
import {
  type GuidePlace,
  type GuideStep,
  nextPlace,
  placeBefore,
  segmentOf,
  SETUP_ITEMS,
  stepsOf,
} from "./setup.logic";
import { useOpenGuide, useSaveGuide } from "./useSetupGuide";

const SCREENS: Record<GuidePlace, () => ReactNode> = {
  choose: Choose,
  agents: AgentsStep,
  github: GithubStep,
  projects: ProjectsStep,
  sail: SailStep,
  end: End,
};

const NOWHERE: readonly SetupFrom[] = [];
const selectPath = (settings: AppSettings) => settings.setupGuide.path;
const selectOpened = (settings: AppSettings) => settings.setupGuide.opened;

/** Route component for `/setup`. */
export function GuideWindow() {
  const at: GuidePlace = useSearch({ strict: false, select: (s) => s.step }) ?? "choose";
  const from = (useSearch({ strict: false, select: (s) => s.from }) as SetupFrom[] | undefined) ?? NOWHERE;
  const set = useSearch({ strict: false, select: (s) => s.set });
  const queryClient = useQueryClient();
  const openGuide = useOpenGuide();
  /** What is picked on Sail's step goes along, to be there when the user is back on it. */
  const open = (place: GuidePlace, alone: readonly SetupFrom[] = NOWHERE) => openGuide(place, { from: alone, set });
  const openSettings = useOpenSettings();
  const leaveWindow = useLeaveWindow();
  const save = useSaveGuide();
  const saveQuietly = useSaveGuide({ quiet: true });
  const path = useSettingsSelect(selectPath);
  const opened = useSettingsSelect(selectOpened);
  const status = useSetupStatus();
  const manages = useManageState();
  const archived = useConnection((s) => s.archived);
  // Once its step has been shown here, GitHub stays one of the steps: connecting it shouldn't count them anew.
  const [withGithub, setWithGithub] = useState(at === "github");
  if (at === "github" && !withGithub) setWithGithub(true);
  const steps = stepsOf(path ?? null, status, withGithub);
  const takesChanges = manages === "yes" && !archived;

  // Opened in any way, it needn't open by itself any more. Tried once: a refused save puts `opened` back to false, which
  // would send it again without end. Nobody asked for it, so nobody is told either.
  const triedOpened = useRef(false);
  useEffect(() => {
    if (!takesChanges || opened !== false || triedOpened.current) return;
    triedOpened.current = true;
    saveQuietly({ opened: true });
  }, [takesChanges, opened, saveQuietly]);

  const settingsPage = from[0] === "settings" && at !== "choose" && at !== "end" ? (from[1] ?? at) : null;
  const toSettings = (step: GuideStep) => openSettings(SETUP_ITEMS[step].page);
  /** Back to where the step was opened from; false when it is one of the guide's own row. */
  const comeBack = (step: GuideStep): boolean => {
    const last = from.at(-1);
    if (last === undefined) return false;
    if (last === "settings") toSettings(step);
    else void open(last, from.slice(0, -1));
    return true;
  };

  const guideAt = (isHere: () => boolean): Guide => ({
    path: path ?? null,
    status,
    steps,
    from,
    set,
    pickSet: (next) => void openGuide(at, { from, set: next, replace: true }),
    choose: (next) => {
      save({ path: next });
      void open(nextPlace(stepsOf(next, status, withGithub), status));
    },
    isHere,
    goOn: async (step) => {
      if (!isHere() || comeBack(step)) return;
      // What was just set up counts at once: the next screen goes by it.
      await queryClient.refetchQueries({ queryKey: queryKeys.setup });
      if (!isHere()) return;
      const now = queryClient.getQueryData<SetupStatus>(queryKeys.setup) ?? status;
      void open(nextPlace(stepsOf(path ?? null, now, withGithub), now, step));
    },
    goBack: (step) => {
      if (!comeBack(step)) void open(placeBefore(steps, step));
    },
    openStep: (step, here) => void open(step, [...from, here]),
    leave: closeAppWindow,
  });
  return (
    <AppRouteModal
      label="Setup guide"
      // A stray press outside would lose what is ticked.
      backdropDismisses={at === "choose" || at === "end"}
      onClosed={() => (settingsPage && settingsPage !== "end" ? toSettings(settingsPage as GuideStep) : leaveWindow())}
      className={cn(
        "bg-popover text-popover-foreground sm:h-auto sm:max-h-full sm:max-w-2xl",
        from.length === 0 && "sm:min-h-[min(35rem,100%)]",
      )}
    >
      <GuideContext value={guideAt(() => true)}>
        <Header at={at} />
        <OfflineBanner />
        <ArchivedBanner />
        {manages === "no" || manages === "unread" ? (
          <ManageNotice className="mx-5 my-4 sm:mx-8">Setting it up is for one that can.</ManageNotice>
        ) : archived ? null : path === undefined || manages !== "yes" ? (
          <div className="flex min-h-40 flex-1 items-center justify-center">
            <Spinner size="lg" tone="muted" />
          </div>
        ) : (
          <Visit key={`${at} ${from.join()}`} at={at} guideAt={guideAt} />
        )}
      </GuideContext>
    </AppRouteModal>
  );
}

/** Asked after a wait, so it is no state: nothing is drawn by it. */
function newVisit() {
  let here = false;
  return { isHere: () => here, set: (next: boolean) => void (here = next) };
}

/** One visit to a screen: what it still waits for once it is over takes the user nowhere (`isHere`). */
function Visit({ at, guideAt }: { at: GuidePlace; guideAt: (isHere: () => boolean) => Guide }) {
  const [visit] = useState(newVisit);
  useLayoutEffect(() => {
    visit.set(true);
    return () => visit.set(false);
  }, [visit]);
  const Screen = SCREENS[at];
  return (
    <GuideContext value={guideAt(visit.isHere)}>
      <div className="flex min-h-0 flex-1 flex-col">
        <Screen />
      </div>
    </GuideContext>
  );
}

function Header({ at }: { at: GuidePlace }) {
  const { path, steps, status, from } = useGuide();
  const label =
    at === "choose" || (path === null && from.length === 0)
      ? "Setup"
      : at === "end"
        ? "Done"
        : from.length > 0
          ? SETUP_ITEMS[at].name
          : `${SETUP_ITEMS[at].name} · ${steps.indexOf(at) + 1} of ${steps.length}`;
  return (
    <header className="flex h-12 shrink-0 items-center gap-3 ps-5 pe-2 max-sm:wco:pe-(--workspace-native-controls-inset) max-sm:wco-start:ps-(--workspace-native-controls-lead) sm:ps-8 sm:pe-3">
      {at === "choose" || path === null || from.length > 0 ? null : (
        <span aria-hidden className="flex w-32 shrink-0 items-center gap-1 max-[22rem]:w-20">
          {steps.map((step) => (
            <span
              key={step}
              className={cn(
                "h-[3px] min-w-0 flex-1 rounded-full",
                SEGMENTS[segmentOf(step, at, steps, status?.[step] ?? "unknown")],
              )}
            />
          ))}
        </span>
      )}
      <span className="text-xs font-medium text-muted-foreground tabular-nums">{label}</span>
      <Button
        size="icon-sm"
        variant="ghost-muted"
        className="ms-auto"
        aria-label="Close. The guide stays in Settings"
        title="Close. The guide stays in Settings"
        onClick={() => closeAppWindow()}
      >
        <XIcon />
      </Button>
    </header>
  );
}

const SEGMENTS = {
  now: "bg-primary",
  done: "bg-success",
  skipped: "bg-warning",
  todo: "bg-muted-foreground/25 light:bg-muted-foreground/42",
} as const;
