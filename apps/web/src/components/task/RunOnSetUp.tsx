import type { Machine } from "@repo/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { create } from "zustand";
import { LazyDialog } from "~/components/layout/LazyDialog";
import { toastManager } from "~/components/ui/toast";
import { api } from "~/lib/api";
import { holdDraftsOf } from "~/lib/drafts";
import { loadable } from "~/lib/loadable.logic";
import { followWhileHidden } from "~/state/hiddenPage";
import { useBoardProject } from "~/state/queries";
import { machineProjectsKey, useMachineProjects, useFleet } from "~/state/fleet";
import {
  pendingCloneOutcome,
  pickOutcome,
  setUpProblem,
  withoutPlace,
  type RunOnOption,
  type RunOnPlace,
} from "./runOn.logic";

// Choosing a machine the project isn't set up on (docs/features/fleet.md#choosing-the-machine): the pick
// opens Set up, and the choice is saved only once the folder is set. A clone takes a while, so a choice waiting for
// one is kept here and saved by PendingRunOn when the clone finishes, wherever the user has gone meanwhile.

/** A script of its own, as it is opened rarely; fetched ahead once the page is idle (`IDLE_CHUNKS`). */
const setUpScript = loadable(() => import("~/components/settings/fleet/SetUpCheckoutDialog"));

const enc = encodeURIComponent;

/** What the choice is saved on: one task's Run on, or the project's Runs on. */
export type RunOnTarget = { kind: "task"; taskId: string; label: string } | { kind: "project"; name: string };

interface PendingChoice {
  /** When the clone was started: a view of the machine read after it says how the clone went. */
  since: number;
  machineId: string;
  projectId: string;
  target: RunOnTarget;
}

const usePending = create<{
  pending: PendingChoice[];
  add: (choice: Omit<PendingChoice, "since">) => void;
  remove: (choice: PendingChoice) => void;
  forget: (place: RunOnPlace) => void;
}>((set) => ({
  pending: [],
  add: (choice) => set((s) => ({ pending: [...withoutPlace(s.pending, choice), { ...choice, since: Date.now() }] })),
  remove: (choice) => set((s) => ({ pending: s.pending.filter((p) => p !== choice) })),
  forget: (place) => set((s) => ({ pending: withoutPlace(s.pending, place) })),
}));
holdDraftsOf(usePending, ({ pending }) => pending.length > 0);

function save(choice: Pick<PendingChoice, "machineId" | "projectId" | "target">): Promise<unknown> {
  return choice.target.kind === "task"
    ? api(`/api/tasks/${enc(choice.target.taskId)}/run-on`, {
        method: "PUT",
        body: { runOn: choice.machineId },
      })
    : api(`/api/projects/${enc(choice.projectId)}`, { method: "PATCH", body: { runOn: choice.machineId } });
}

const failed = (title: string) => (error: unknown) =>
  toastManager.add({ type: "error", title, description: error instanceof Error ? error.message : String(error) });

/**
 * For a Run on menu: `pick` does what `pickOutcome` says (opens Set up, drops a choice waiting for a clone here) and
 * returns its `next`, for the menu to save the choice. `dialog` is Set up, rendered outside the menu so it outlives it.
 * Cancel keeps the choice as it was.
 */
export function useRunOnSetUp({
  projectId,
  target,
  current,
  apply,
}: {
  projectId: string | undefined;
  target: RunOnTarget;
  /** How the current choice reads ("Project default", "engine"), for the dialog's line about Cancel. */
  current: string;
  /** Saves the choice once the folder is set. */
  apply: (machineId: string) => void;
}): {
  pick: (
    option: Pick<RunOnOption, "value" | "needsSetUp">,
    value: string | null,
  ) => ReturnType<typeof pickOutcome>["next"];
  dialog: ReactNode;
} {
  const machines = useFleet().data?.machines;
  const [machineId, setMachineId] = useState<string | null>(null);
  const projects = useMachineProjects(machineId);
  const addPending = usePending((s) => s.add);
  const forget = usePending((s) => s.forget);
  const queryClient = useQueryClient();
  const machine: Machine | undefined = machines?.find((m) => m.id === machineId);
  const view = projects.data?.projects.find((p) => p.projectId === projectId);

  const title = useBoardProject(projectId)?.title ?? "the project";

  const chose = () => {
    if (projectId) forget({ projectId, target });
  };
  const pick = (option: Pick<RunOnOption, "value" | "needsSetUp">, value: string | null) => {
    const outcome = pickOutcome(option, value);
    if (outcome.forget) chose();
    if (outcome.next === "set-up") setMachineId(option.value);
    return outcome.next;
  };
  const onSetUp = (how: "used" | "cloning") => {
    if (!machine || !projectId) return;
    if (how === "used") {
      chose();
      apply(machine.id);
      return;
    }
    addPending({ machineId: machine.id, projectId, target });
    // Read the machine again now: what is cached may be from before the clone, an earlier try's failure say.
    void queryClient.invalidateQueries({ queryKey: machineProjectsKey(machine.id) });
  };
  const close = () => setMachineId(null);
  const who = target.kind === "project" ? `${target.name}'s tasks run on` : `${target.label} runs on`;
  const dialog =
    machine && projectId ? (
      <LazyDialog
        page={setUpScript}
        open
        onClose={close}
        title={`Set up ${title} on ${machine.name}`}
        failedTitle="Couldn't load Set up"
      >
        {({ SetUpCheckout, SetUpDialog, SetUpWaiting }) => (
          <SetUpDialog onClose={close}>
            {view ? (
              <SetUpCheckout
                machine={machine}
                view={view}
                then={`Once it's set up, ${who} ${machine.name}. Cancel keeps ${current}.`}
                onSetUp={onSetUp}
                onClose={close}
              />
            ) : (
              <SetUpWaiting
                machine={machine}
                projectTitle={title}
                {...setUpProblem(projects, machine.name, title)}
                retrying={projects.isFetching}
                onRetry={() => void projects.refetch()}
                onClose={close}
              />
            )}
          </SetUpDialog>
        )}
      </LazyDialog>
    ) : null;
  return { pick, dialog };
}

/** Saves each choice waiting for a clone once the clone has finished; mounted once, in the app shell. */
export function PendingRunOn() {
  const pending = usePending((s) => s.pending);
  return (
    <>
      {pending.map((choice) => (
        <PendingChoiceWatcher key={`${choice.machineId}:${choice.projectId}:${choiceKey(choice)}`} choice={choice} />
      ))}
    </>
  );
}

const choiceKey = (choice: PendingChoice) => (choice.target.kind === "task" ? choice.target.taskId : "project");

function PendingChoiceWatcher({ choice }: { choice: PendingChoice }) {
  const projects = useMachineProjects(choice.machineId);
  const remove = usePending((s) => s.remove);
  const machineName = useFleet().data?.machines.find((m) => m.id === choice.machineId)?.name ?? "the machine";
  const view = projects.data?.projects.find((p) => p.projectId === choice.projectId);
  const seen = useRef(false);
  const done = useRef(false);
  const fetchedAt = projects.dataUpdatedAt;
  // The move is made once the clone is done, also when nobody is looking by then.
  useEffect(() => followWhileHidden("fleet.changed"), []);
  useEffect(() => {
    if (done.current) return;
    if (view?.clone?.state === "running") seen.current = true;
    const outcome = pendingCloneOutcome(view, seen.current || fetchedAt > choice.since);
    if (outcome === "wait") return;
    done.current = true;
    remove(choice);
    const where = choice.target.kind === "task" ? choice.target.label : choice.target.name;
    if (outcome === "save") {
      void save(choice).catch(failed(`Couldn't move ${where} to ${machineName}`));
      return;
    }
    // Failed (the machine's card says why) or cancelled: the choice stays as it was.
    toastManager.add({
      type: "error",
      title: choice.target.kind === "task" ? `${where} stays where it was` : `${where}'s Runs on stays as it was`,
      description: `The clone on ${machineName} didn't finish, so it wasn't moved there.`,
    });
  }, [view, fetchedAt, choice, remove, machineName]);
  return null;
}
