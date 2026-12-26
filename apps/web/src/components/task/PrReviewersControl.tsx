import {
  SAIL_REVIEW_PRS,
  configuredReviewers,
  INHERIT,
  MAX_PR_REVIEWERS,
  resolveOperationModel,
  resolvePrReviewers,
  reviewerLabel,
  type ModelChoice,
  type OperationSettings,
  type TaskDetail,
} from "@repo/contracts";
import { CheckIcon, ChevronDownIcon, MinusIcon, PlusIcon, XIcon } from "lucide-react";
import { entryFor } from "~/components/sail/sail.logic";
import { ComposerControl } from "~/components/handoff/T3LaunchPickers";
import { inheritDetail, shortResolution } from "~/components/models/choicePicker.logic";
import { ModelChoicePicker } from "~/components/models/ModelChoicePicker";
import { ProviderIcon } from "~/components/settings/agents/ProviderIcon";
import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { cn } from "~/lib/utils";
import { useSailEpicScope, useSailOverview, useSailScope, useOperationSettings } from "~/state/queries";
import type { PrReviewersEdit } from "~/state/taskWrites";
import {
  changePrReviewerModels,
  offersCount,
  pickedAt,
  prReviewersLabel,
  prReviewersMode,
  stepPrReviewersCount,
  switchPrReviewersMode,
  type PrReviewersMode,
} from "./prReviewers.logic";

/** What a reviewer's model comes down to for PR reviews: its provider, and "Claude Code · opus". */
function reviewerOn(model: ModelChoice, settings: OperationSettings) {
  const resolution = resolveOperationModel("prReview", { automation: [model] }, settings);
  if (!resolution.ok) return { provider: null, label: shortResolution(resolution) };
  return {
    provider: resolution.provider,
    label: reviewerLabel({ provider: resolution.provider, model: resolution.model }) ?? resolution.provider,
  };
}

/**
 * The task's PR reviewers, in its Sail section: Review PRs' own (the field is null), a number of Review PRs'
 * reviewers, or models of its own. One menu holds all three: the number's stepper over Review PRs' list, and the picked
 * models as rows that each open the model picker beside it. Reads Review PRs' config at the task's epic, else its
 * project, as the server does.
 */
export function PrReviewersControl({
  task,
  onChange,
}: {
  task: TaskDetail;
  onChange: (edit: PrReviewersEdit) => void;
}) {
  const settings = useOperationSettings("prReview");
  const automation = useSailOverview().data?.automations.find((a) => a.key === SAIL_REVIEW_PRS);
  // Read where the server resolves a task's reviewers: its epic's scope (which layers the project's and the board's),
  // else its project's.
  const epicId = task.parent?.id ?? null;
  const projectScope = useSailScope(task.projectId, epicId === null).data;
  const epicScope = useSailEpicScope(task.projectId, epicId ?? "", epicId !== null).data;
  const scope = epicId === null ? projectScope : epicScope;
  if (!settings || !automation) return null;
  const config = { ...automation.defaults, ...entryFor(scope, automation).effectiveConfig };
  const listed = configuredReviewers(config);
  const following = resolvePrReviewers(null, config);
  const running = resolvePrReviewers(task, config);
  const value = task.prReviewers ?? null;
  const mode = prReviewersMode(value);
  const set = (next: TaskDetail["prReviewers"]) => onChange(() => next ?? null);
  const changeModels = (change: Parameters<typeof changePrReviewerModels>[1]) =>
    onChange((current) => changePrReviewerModels(current, change));
  const on = running.map((r) => reviewerOn(r.model, settings));
  const modes: Array<{ value: PrReviewersMode; label: string; detail: string }> = [
    {
      value: "follow",
      label: "Follow Review PRs",
      detail: following.map((r) => reviewerOn(r.model, settings).label).join(", "),
    },
    // A number only means something when Review PRs lists more than one; a count already saved stays reachable.
    ...(offersCount(listed.length, mode)
      ? [
          {
            value: "count" as const,
            label: "A number of them",
            detail: "More or fewer of Review PRs' reviewers, top first",
          },
        ]
      : []),
    { value: "models", label: "Pick models", detail: "Exactly these, on Review PRs' rounds" },
  ];
  const inherit = { label: "Inherit", detail: inheritDetail("prReview", { task }, settings) };
  const pool = listed.map((r) => reviewerOn(r.model, settings));
  return (
    <Popover>
      <PopoverTrigger
        render={<ComposerControl size="xs" aria-label="PR reviewers" className="-ms-1.75 min-w-0" />}
        title={on.map((o) => o.label).join("\n")}
      >
        <span className="flex items-center">
          {on.map((o, i) =>
            o.provider ? (
              <ProviderIcon
                // oxlint-disable-next-line react/no-array-index-key -- the same provider can review twice
                key={i}
                id={o.provider}
                className="size-3.5 rounded-sm bg-background ring-2 ring-background not-first:-ms-1"
              />
            ) : null,
          )}
        </span>
        <span className="min-w-0 truncate">{prReviewersLabel(mode, running.length, listed.length)}</span>
        <ChevronDownIcon aria-hidden className="-me-1 size-3.5 opacity-60" />
      </PopoverTrigger>
      <PopoverPopup align="start" padding="none" className="w-75 max-w-[calc(100vw-2rem)]">
        <div className="flex flex-col p-1">
          <div role="radiogroup" aria-label="How this task picks its PR reviewers" className="flex flex-col">
            {modes.map((m) => (
              <button
                key={m.value}
                type="button"
                role="radio"
                aria-checked={mode === m.value}
                className={cn(MENU_ROW, "py-1.5", mode === m.value && "bg-foreground/[0.08]")}
                onClick={() => set(switchPrReviewersMode(m.value, value, running))}
              >
                <span className="min-w-0 flex-1">
                  <span className="block">{m.label}</span>
                  <span className="block text-xs text-muted-foreground">{m.detail}</span>
                </span>
                {mode === m.value ? <CheckIcon aria-hidden className="size-3.5" /> : null}
              </button>
            ))}
          </div>
          {value && "count" in value ? (
            <>
              <Separator />
              <div className="flex min-h-7 items-center gap-2 px-2 text-sm text-foreground">
                <span className="flex-1">Reviewers</span>
                <Button
                  size="icon-micro"
                  variant="ghost"
                  aria-label="One reviewer fewer"
                  disabled={value.count <= 1}
                  onClick={() => set(stepPrReviewersCount(value.count, -1, listed.length))}
                >
                  <MinusIcon />
                </Button>
                <span className="w-4 text-center text-xs tabular-nums">{running.length}</span>
                <Button
                  size="icon-micro"
                  variant="ghost"
                  aria-label="One reviewer more"
                  disabled={value.count >= listed.length}
                  onClick={() => set(stepPrReviewersCount(value.count, 1, listed.length))}
                >
                  <PlusIcon />
                </Button>
              </div>
              {/* Review PRs' list, top first: the first N review this task. */}
              <ol aria-label="Review PRs' reviewers" className="flex flex-col">
                {pool.map((r, i) => (
                  <li
                    // oxlint-disable-next-line react/no-array-index-key -- the same model can be listed twice; its place is its identity
                    key={i}
                    className={cn(
                      "flex min-h-7 items-center gap-2 px-2 text-sm text-foreground",
                      i >= running.length && "opacity-45",
                    )}
                  >
                    <span className="w-2.5 text-2xs text-muted-foreground tabular-nums">{i + 1}</span>
                    {r.provider ? <ProviderIcon id={r.provider} className="size-3.5 rounded-sm" /> : null}
                    <span className="min-w-0 flex-1 truncate">{r.label}</span>
                  </li>
                ))}
              </ol>
            </>
          ) : null}
          {value && "models" in value ? (
            <>
              <Separator />
              <div className="px-2 pt-1 pb-0.5 text-xs font-medium text-muted-foreground">Reviewers</div>
              {value.models.map((model, index) => (
                // oxlint-disable-next-line react/no-array-index-key -- a model may be picked twice; its place is its identity
                <div key={index} className="flex min-w-0 items-center">
                  <ModelChoicePicker
                    op="prReview"
                    value={model}
                    inherit={inherit}
                    ariaLabel={`PR reviewer ${index + 1}`}
                    variant="row"
                    leading={<span className="w-2.5 text-2xs text-muted-foreground tabular-nums">{index + 1}</span>}
                    className="flex-1"
                    onChange={(next) =>
                      changeModels({ kind: "set", picked: pickedAt(value.models, index), model: next ?? INHERIT })
                    }
                  />
                  {value.models.length > 1 ? (
                    <Button
                      size="icon-micro"
                      variant="ghost"
                      aria-label={`Remove PR reviewer ${index + 1}`}
                      onClick={() => changeModels({ kind: "remove", picked: pickedAt(value.models, index) })}
                    >
                      <XIcon />
                    </Button>
                  ) : null}
                </div>
              ))}
              {value.models.length < MAX_PR_REVIEWERS ? (
                <button
                  type="button"
                  className={cn(MENU_ROW, "text-muted-foreground hover:text-foreground")}
                  onClick={() => changeModels({ kind: "add", model: INHERIT })}
                >
                  <PlusIcon aria-hidden className="size-3.5" />
                  Add reviewer
                </button>
              ) : null}
            </>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

/** A row of the menu, as Base UI's menu items look. */
const MENU_ROW =
  "flex min-h-7 w-full cursor-pointer items-center gap-2 rounded-sm px-2 text-left text-sm text-foreground outline-none hover:bg-accent focus-visible:bg-accent";

function Separator() {
  return <div aria-hidden className="mx-2 my-1 h-px bg-border/70" />;
}
