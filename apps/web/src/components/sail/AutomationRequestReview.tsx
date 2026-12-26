import {
  actionRunsCode,
  actionScripts,
  customAllowedTools,
  type AutomationRequest,
  type CustomAutomation,
} from "@repo/contracts";
import { BotIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";
import { EditorFooter, EditorHeader, EditorPanel, EditorTitle } from "~/components/settings/EditorFrame";
import { Diff } from "~/components/settings/SuggestionsSection";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { useApproveAutomation, useDismissAutomationRequest } from "~/state/customAutomations";
import { useSettings } from "~/state/queries";
import { requestPlaces } from "./automationRequest.logic";
import { addedTools, automationChanges, changesScripts, definitionFields } from "./changeReview.logic";
import { CodeText, OffBecauseNotice } from "./InputsAndSlots";
import { ScriptWarning } from "./ScriptWarning";

/**
 * What an agent asks for (docs/features/cortex.md#automations-agents-write): an automation it wrote,
 * all of it, or the difference a change makes, with where it runs. The owner says yes to exactly what is shown: the
 * server refuses the yes when any of it has changed since.
 */
export function AutomationRequestReview({
  custom,
  request,
  onDone,
  onCancel,
  onEdit,
  onRefused,
}: {
  custom: CustomAutomation;
  request: AutomationRequest;
  onDone: () => void;
  onCancel: () => void;
  onEdit: () => void;
  /** The yes was refused: what is shown may be out of date. */
  onRefused: () => void;
}) {
  const profiles = useSettings().data?.modelProfiles ?? [];
  const approve = useApproveAutomation();
  const dismiss = useDismissAutomationRequest();
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const change = request.kind === "change";
  const { next } = request;
  const asked = custom.proposal ?? null;
  const changes = change ? automationChanges(request.current, next, profiles) : [];
  const tools = change ? addedTools(request.current, next) : customAllowedTools(next.action);
  const newCode = change
    ? changesScripts(request.current, next) ||
      (next.action.kind === "shell" && JSON.stringify(next.action) !== JSON.stringify(request.current.action))
    : actionRunsCode(next.action);
  const code =
    next.action.kind === "shell" ? "command" : actionScripts(next.action).length === 1 ? "script" : "scripts";
  const places = requestPlaces(request);
  // Only for the version it was given to: a newer one has to be read again.
  const read = confirmed === request.version;

  return (
    <>
      <EditorHeader>
        <EditorTitle>{change ? `Change to ${custom.name}` : `Switch on ${custom.name}`}</EditorTitle>
        <p className="text-sm text-muted-foreground">
          {request.by ? `${change ? "Proposed" : "Written"} by ${request.by.name ?? "an agent"}` : "It is off"}
          {request.at ? `, ${formatRelativeTimeLabel(request.at)}` : ""}.{" "}
          {change
            ? "The automation goes on as it is until you apply the change. Its switches stay as they are."
            : "It runs nothing until you switch it on."}
        </p>
      </EditorHeader>
      <div className="space-y-4">
        {request.note ? (
          <Alert variant="info">
            <BotIcon />
            <AlertTitle>From the agent</AlertTitle>
            <AlertDescription>
              <p className="whitespace-pre-wrap">{request.note}</p>
            </AlertDescription>
          </Alert>
        ) : null}

        {/* Of the automation as it is: applying a change leaves it. A yes to switch it on is refused with it. */}
        {change && custom.offBecause ? <OffBecauseNotice reason={custom.offBecause} /> : null}

        {change ? (
          changes.length === 0 ? (
            <p className="px-3 text-sm text-muted-foreground sm:px-4">
              What it does stays the same; only where it runs changes.
            </p>
          ) : (
            <div className="space-y-3">
              {changes.map((field) => (
                <section key={field.title} className="space-y-1.5" aria-label={`${field.title} change`}>
                  <h2 className="px-1 text-xs font-medium text-foreground/80">{field.title}</h2>
                  <Diff before={field.before} after={field.after} />
                </section>
              ))}
            </div>
          )
        ) : (
          <EditorPanel className="space-y-4">
            {definitionFields(next, profiles).map((field) => (
              <section key={field.title} className="flex flex-col gap-1.5" aria-label={field.title}>
                <h2 className="text-xs font-medium text-foreground/80">{field.title}</h2>
                {field.code ? (
                  // Never cut short or scrolled inside: the owner says yes to all of it.
                  <pre className="rounded-md bg-muted/60 px-3 py-2 font-mono text-2xs whitespace-pre-wrap [overflow-wrap:anywhere] text-foreground/85">
                    {field.text}
                  </pre>
                ) : (
                  <p className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{field.text}</p>
                )}
              </section>
            ))}
          </EditorPanel>
        )}

        {request.skill ? (
          <EditorPanel className="flex flex-col gap-1.5">
            <h2 className="text-xs font-medium text-foreground/80">Skill: {request.skill.name}</h2>
            {/* Read in full like the script: the yes keeps it, and every machine's agents get it. */}
            <pre className="rounded-md bg-muted/60 px-3 py-2 font-mono text-2xs whitespace-pre-wrap [overflow-wrap:anywhere] text-foreground/85">
              {request.skill.body}
            </pre>
            <p className="text-2xs text-muted-foreground">
              Your yes keeps it in the board&apos;s skills, which go to each of your machines; a name you use already is
              kept apart.
            </p>
          </EditorPanel>
        ) : null}

        <EditorPanel className="space-y-2">
          <h2 className="text-xs font-medium text-foreground/80">Where it runs</h2>
          <p className="text-sm">{places.heading}</p>
          {places.rows.length > 0 ? (
            <ul className="space-y-1 text-sm">
              {places.rows.map((row) => (
                <li key={row.id} className="flex flex-wrap gap-x-2">
                  <span className="min-w-0 [overflow-wrap:anywhere]">{row.title}</span>
                  <span className={row.tone === "info" ? "text-muted-foreground" : "text-warning-foreground"}>
                    {row.where}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          {places.note ? <p className="text-2xs text-muted-foreground">{places.note}</p> : null}
        </EditorPanel>

        {tools.length > 0 ? (
          <Alert variant="warning">
            <TriangleAlertIcon />
            <AlertDescription>
              {change ? "It adds tools the agent" : "Its agent"} may use without asking: {tools.join(", ")}. They run
              unattended, with your access.
            </AlertDescription>
          </Alert>
        ) : null}
        {request.refusal ? (
          <Alert variant="warning">
            <TriangleAlertIcon />
            <AlertTitle>{change ? "It can't be applied yet" : "It can't be switched on yet"}</AlertTitle>
            <AlertDescription>
              <span>
                <CodeText text={request.refusal} />.
              </span>
            </AlertDescription>
          </Alert>
        ) : null}
        {newCode ? (
          <EditorPanel className="space-y-3">
            <ScriptWarning>
              <p>Read the {code} above to the end first.</p>
            </ScriptWarning>
            <div className="flex items-center justify-between gap-4">
              <span className="text-sm">I&apos;ve read the {code} and I understand it runs on my machine as me</span>
              <Switch
                aria-label={`Confirm the ${code} runs on your machine`}
                checked={read}
                onCheckedChange={(on) => setConfirmed(on ? request.version : null)}
              />
            </div>
          </EditorPanel>
        ) : null}
      </div>
      <EditorFooter className="sm:items-center">
        <Button variant="ghost" className="sm:me-auto" onClick={onCancel}>
          Back
        </Button>
        {asked ? (
          <Button
            variant="outline"
            busy={dismiss.isPending}
            onClick={() =>
              dismiss.mutate(custom.id, {
                onSuccess: () => {
                  toastManager.add({
                    type: "info",
                    title: change ? `Kept ${custom.name} as it was` : `Deleted ${custom.name}`,
                  });
                  onDone();
                },
              })
            }
          >
            {change ? "Keep current" : "Delete"}
          </Button>
        ) : null}
        {change ? null : (
          <Button variant="outline" onClick={onEdit}>
            Edit
          </Button>
        )}
        <Button
          busy={approve.isPending}
          disabled={request.refusal !== null || (newCode && !read)}
          onClick={() =>
            approve.mutate(
              { id: custom.id, version: request.version },
              {
                onSuccess: (done) => {
                  toastManager.add({
                    type: "success",
                    title: change ? `Applied the change to ${done.name}` : `${done.name} is on`,
                  });
                  onDone();
                },
                onError: onRefused,
              },
            )
          }
        >
          {change ? "Apply change" : "Switch on"}
        </Button>
      </EditorFooter>
    </>
  );
}
