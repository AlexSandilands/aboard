import type { ReviewFinding } from "@repo/contracts";
import { CheckIcon, InfoIcon, OctagonAlertIcon, RotateCcwIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { Markdown } from "~/components/markdown/Markdown";
import { OneRow, type RowTone } from "~/components/shared/OneRow";
import { InlineInput } from "~/components/task/InlineInput";
import { Button } from "~/components/ui/button";
import { useResolveFinding } from "~/state/mutations";
import { findingLocation, sortFindings } from "./review.logic";

const STATUS_LABEL: Record<ReviewFinding["status"], string> = {
  open: "Open",
  fixed: "Fixed",
  wont_fix: "Won't fix",
};

const SEVERITY: Record<ReviewFinding["severity"], { label: string; icon: ReactNode; tone: RowTone; ink: string }> = {
  blocking: { label: "Blocking", icon: <OctagonAlertIcon />, tone: "error", ink: "text-destructive-foreground" },
  major: { label: "Major", icon: <TriangleAlertIcon />, tone: "warning", ink: "text-warning-foreground" },
  minor: { label: "Minor", icon: <InfoIcon />, tone: "muted", ink: "" },
  nit: { label: "Nit", icon: <InfoIcon />, tone: "muted", ink: "" },
};

/** Findings of local review, the open and worst ones first. */
export function Findings({ taskId, findings }: { taskId: string; findings: ReadonlyArray<ReviewFinding> }) {
  return (
    <ul>
      {sortFindings(findings).map((f) => (
        <li key={f.id}>
          <Finding taskId={taskId} finding={f} />
        </li>
      ))}
    </ul>
  );
}

/** The finding in words first; how bad it is, its number and its place are the line about it. */
function Finding({ taskId, finding }: { taskId: string; finding: ReviewFinding }) {
  const { mutate: resolve } = useResolveFinding();
  const isOpen = finding.status === "open";
  const [expanded, setExpanded] = useState(isOpen);
  const [declining, setDeclining] = useState(false);
  const severity = SEVERITY[finding.severity];
  const set = (status: ReviewFinding["status"], note?: string) =>
    resolve({ taskId, finding: finding.id, status, ...(note ? { note } : {}) });
  const about = [finding.label, findingLocation(finding)].filter(Boolean).join(" · ");
  return (
    <OneRow
      icon={isOpen ? severity.icon : finding.status === "fixed" ? <CheckIcon /> : <XIcon />}
      tone={isOpen ? severity.tone : "muted"}
      name={<span className={isOpen ? undefined : "text-muted-foreground"}>{finding.title}</span>}
      detail={
        <>
          {isOpen ? null : `${STATUS_LABEL[finding.status]} · `}
          <span className={isOpen ? severity.ink : undefined}>{severity.label}</span> · {about}
        </>
      }
      expanded={expanded}
      target={{ onClick: () => setExpanded(!expanded) }}
    >
      {declining ? (
        <EditingControls>
          <InlineInput
            value=""
            placeholder="Why won't this be fixed?"
            ariaLabel={`Reason for not fixing ${finding.label}`}
            onCommit={(note) => {
              setDeclining(false);
              set("wont_fix", note);
            }}
            onCancel={() => setDeclining(false)}
          />
        </EditingControls>
      ) : null}
      {expanded ? (
        <div className="space-y-1.5 pt-0.5">
          {finding.body ? <Markdown size="sm">{finding.body}</Markdown> : null}
          {finding.suggestion ? <Markdown size="sm">{`Suggestion: ${finding.suggestion}`}</Markdown> : null}
          {finding.resolutionNote ? (
            <Markdown size="sm">{`${STATUS_LABEL[finding.status]}${finding.resolvedBy ? ` by ${finding.resolvedBy}` : ""}: ${finding.resolutionNote}`}</Markdown>
          ) : null}
        </div>
      ) : null}
      {/* An open finding's are always there, as the way on; a settled one's Reopen is with what it says. */}
      {declining || !(isOpen || expanded) ? null : (
        <EditingControls>
          <div className="-ms-2 flex gap-0.5 pt-1">
            {isOpen ? (
              <>
                <Button size="xs" variant="ghost-muted" onClick={() => set("fixed")}>
                  <CheckIcon />
                  Mark fixed
                </Button>
                <Button size="xs" variant="ghost-muted" onClick={() => setDeclining(true)}>
                  <XIcon />
                  Won&apos;t fix…
                </Button>
              </>
            ) : (
              <Button size="xs" variant="ghost-muted" onClick={() => set("open")}>
                <RotateCcwIcon />
                Reopen
              </Button>
            )}
          </div>
        </EditingControls>
      )}
    </OneRow>
  );
}
