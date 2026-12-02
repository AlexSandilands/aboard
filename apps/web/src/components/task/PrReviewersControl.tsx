import {
  AUTOPILOT_REVIEW_PRS,
  configuredReviewers,
  INHERIT,
  MAX_PR_REVIEWERS,
  resolveOperationModel,
  resolvePrReviewers,
  reviewerLabel,
  type ModelChoice,
  type OperationSettings,
  type TaskDetail,
  type TaskPrReviewers,
} from "@repo/contracts";
import { ChevronDownIcon, MinusIcon, PlusIcon } from "lucide-react";
import { entryFor } from "~/components/autopilot/autopilot.logic";
import { ComposerControl } from "~/components/handoff/T3LaunchPickers";
import { inheritDetail, shortResolution } from "~/components/models/choicePicker.logic";
import { ModelChoicePicker } from "~/components/models/ModelChoicePicker";
import { ProviderIcon } from "~/components/settings/agents/ProviderIcon";
import { Button } from "~/components/ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "~/components/ui/menu";
import { useAutopilotEpicScope, useAutopilotOverview, useAutopilotScope, useOperationSettings } from "~/state/queries";
import {
  changePrReviewerModels,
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
 * The task's PR reviewers, in its Autopilot section: Review PRs' own (the field is null), a number of Review PRs'
 * reviewers, or models of its own. Reads Review PRs' config at the task's epic, else its project, as the server does.
 */
export function PrReviewersControl({
  task,
  onChange,
}: {
  task: TaskDetail;
  onChange: (next: TaskPrReviewers | null) => void;
}) {
  const settings = useOperationSettings("prReview");
  const automation = useAutopilotOverview().data?.automations.find((a) => a.key === AUTOPILOT_REVIEW_PRS);
  // Read where the server resolves a task's reviewers: its epic's scope (which layers the project's and the board's),
  // else its project's.
  const epicId = task.parent?.id ?? null;
  const projectScope = useAutopilotScope(task.projectId, epicId === null).data;
  const epicScope = useAutopilotEpicScope(task.projectId, epicId ?? "", epicId !== null).data;
  const scope = epicId === null ? projectScope : epicScope;
  if (!settings || !automation) return null;
  const config = { ...automation.defaults, ...entryFor(scope, automation).effectiveConfig };
  const listed = configuredReviewers(config);
  const following = resolvePrReviewers(null, config);
  const running = resolvePrReviewers(task, config);
  const value = task.prReviewers ?? null;
  const mode = prReviewersMode(value);
  const on = running.map((r) => reviewerOn(r.model, settings));
  const modes: Array<{ value: PrReviewersMode; label: string; detail: string }> = [
    {
      value: "follow",
      label: "Follow Review PRs",
      detail: following.map((r) => reviewerOn(r.model, settings).label).join(", "),
    },
    { value: "count", label: "A number of them", detail: "More or fewer of Review PRs' reviewers, top first" },
    { value: "models", label: "Pick models", detail: "Exactly these, on Review PRs' rounds" },
  ];
  const inherit = { label: "Inherit", detail: inheritDetail("prReview", { task }, settings) };
  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
      <Menu>
        <MenuTrigger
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
        </MenuTrigger>
        <MenuPopup align="start" className="max-w-80">
          <MenuRadioGroup
            value={mode}
            onValueChange={(next: PrReviewersMode) => onChange(switchPrReviewersMode(next, value, running))}
          >
            {modes.map((m) => (
              <MenuRadioItem key={m.value} value={m.value} className="py-1.5" closeOnClick>
                <span className="block">{m.label}</span>
                <span className="block text-xs text-muted-foreground">{m.detail}</span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
      {value && "count" in value ? (
        <span className="flex items-center gap-0.5">
          <Button
            size="icon-micro"
            variant="ghost"
            aria-label="One reviewer fewer"
            disabled={value.count <= 1}
            onClick={() => onChange(stepPrReviewersCount(value.count, -1, listed.length))}
          >
            <MinusIcon />
          </Button>
          <span className="w-4 text-center text-xs tabular-nums">{running.length}</span>
          <Button
            size="icon-micro"
            variant="ghost"
            aria-label="One reviewer more"
            disabled={value.count >= listed.length}
            onClick={() => onChange(stepPrReviewersCount(value.count, 1, listed.length))}
          >
            <PlusIcon />
          </Button>
          <span className="text-2xs text-muted-foreground">of {listed.length}</span>
        </span>
      ) : null}
      {value && "models" in value ? (
        <span className="flex w-full min-w-0 flex-wrap items-center gap-1">
          {value.models.map((model, index) => (
            <span
              // oxlint-disable-next-line react/no-array-index-key -- a model may be picked twice; its place is its identity
              key={index}
              className="inline-flex max-w-full min-w-0 items-center rounded-full border border-border/60"
            >
              <ModelChoicePicker
                op="prReview"
                value={model}
                inherit={inherit}
                ariaLabel={`PR reviewer ${index + 1}`}
                size="xs"
                className="rounded-full"
                onChange={(next) =>
                  onChange(changePrReviewerModels(value.models, { kind: "set", index, model: next ?? INHERIT }))
                }
              />
              {value.models.length > 1 ? (
                <Button
                  size="icon-micro"
                  variant="ghost"
                  className="rounded-full"
                  aria-label={`Remove PR reviewer ${index + 1}`}
                  onClick={() => onChange(changePrReviewerModels(value.models, { kind: "remove", index }))}
                >
                  <MinusIcon />
                </Button>
              ) : null}
            </span>
          ))}
          {value.models.length < MAX_PR_REVIEWERS ? (
            <Button
              size="xs"
              variant="ghost"
              className="rounded-full text-muted-foreground"
              onClick={() => onChange(changePrReviewerModels(value.models, { kind: "add", model: INHERIT }))}
            >
              <PlusIcon />
              Add
            </Button>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}
