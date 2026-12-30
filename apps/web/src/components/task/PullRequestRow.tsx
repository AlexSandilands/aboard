import { checksWaitText, prMergeAction, saysBlocked, type TaskDetail, type TaskLink } from "@repo/contracts";
import {
  BellOffIcon,
  ChevronDownIcon,
  CopyIcon,
  EllipsisIcon,
  GitMergeIcon,
  GitPullRequestArrowIcon,
  RefreshCwIcon,
  WrenchIcon,
} from "lucide-react";
import { Fragment, type ReactNode } from "react";

import { FixInMenuItems, usePrSlot } from "~/components/handoff/FixPrMenu";
import { PR_SAIL_LABEL, PR_SAIL_TITLE } from "~/components/handoff/fixPr.logic";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { mergeButtonLabel } from "~/components/merge/merge.logic";
import { WarningLine } from "~/components/shared/OneRow";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuSub, MenuSubPopup, MenuSubTrigger, MenuTrigger } from "~/components/ui/menu";
import { useChecksWait } from "~/hooks/useChecksWait";
import { useNow } from "~/hooks/useNow";
import { linkProps } from "~/lib/t3Links";
import { cn } from "~/lib/utils";
import { useReadOnly } from "~/state/connection";
import { useDismissAttention, useMergePr, useRefreshLink } from "~/state/mutations";
import { useDialogs } from "~/state/ui";
import { handOverLinkId, notMergingLinkId, prFlags } from "./attentionFlags.logic";
import { copyToClipboard } from "./InlineInput";
import { checkedAgoLabel, CHECKS_WAIT_WHY, hostnameOf, mergeBlockedLine, prReviewLine } from "./links.logic";
import { PR_STATE, RemoveItem } from "./LinksSection";
import { NowRow } from "./NowRow";
import { StuckHandOverButton } from "./RunOn";
import { NotMergingText } from "./SailFlags";
import { SignOffLine } from "./SignOff";
import { otherBlocker, signOffView } from "./signOff.logic";

export type PrLink = Extract<TaskLink, { kind: "pr" }>;

const isLive = (link: PrLink) => link.snapshot?.state === "open" || link.snapshot?.state === "draft";

const CHECKS = {
  passing: { text: "Checks passing", tone: "" },
  failing: { text: "Checks failing", tone: "text-destructive-foreground" },
  pending: { text: "Checks running", tone: "" },
} as const;

const REVIEW_TONE: Record<string, string> = {
  changes_requested: "text-warning-foreground",
};

/**
 * A pull request in Now: its checks, review and conflicts in words, where only what is wrong has a colour, and its one
 * action beside it.
 */
export function PullRequestRow({ task, link, onRemove }: { task: TaskDetail; link: PrLink; onRemove: () => void }) {
  const { mutate: refresh, isPending: refreshing } = useRefreshLink();
  const { mutate: mergePr, isPending: disabling } = useMergePr({ doing: "Turning auto-merge off…" });
  const { mutate: dismiss } = useDismissAttention();
  const readOnly = useReadOnly();
  const openMergePr = useDialogs((s) => s.openMergePr);
  const snapshot = link.snapshot;
  const slot = usePrSlot(task, link);
  const checksWait = useChecksWait(task, link);
  const checkedAgo = checkedAgoLabel(link.syncedAt, useNow(5_000).getTime());
  const state = snapshot ? PR_STATE[snapshot.state] : null;
  const title = snapshot?.title ?? link.label ?? (link.ref ? link.ref.repo : (hostnameOf(link.url) ?? link.url));
  const flags = prFlags(task.attention, link.id);
  const live = isLive(link);
  const prs = task.links.filter((l): l is PrLink => l.kind === "pr");
  const notMerging = otherBlocker(task);
  const blocker =
    notMerging && notMergingLinkId(notMerging, task.attention, prs.filter(isLive)) === link.id ? notMerging : null;
  // The requests are the task's, so one row has them.
  const asks = prs.find(isLive)?.id === link.id ? signOffView(task).asks : [];
  const optional = snapshot?.optionalChecks?.failing
    ? ` (${snapshot.optionalChecks.failing} optional failing)`
    : snapshot?.optionalChecks?.pending
      ? ` (${snapshot.optionalChecks.pending} optional running)`
      : "";
  const checks = live && snapshot && snapshot.checks in CHECKS ? CHECKS[snapshot.checks as keyof typeof CHECKS] : null;
  const review = prReviewLine(snapshot);
  const parts: { key: string; node: ReactNode }[] = [];
  // Nearly always the task's own title, a few lines up, so then the row says what it is instead.
  const named = title !== task.title || !link.ref;
  if (link.ref && named) parts.push({ key: "n", node: <span className="tabular-nums">#{link.ref.number}</span> });
  // The icon has the state's colour; in the line only what is wrong has one.
  if (state) parts.push({ key: "s", node: state.label });
  if (live && snapshot?.mergeable === "conflicting")
    parts.push({ key: "c", node: <span className="text-warning-foreground">Merge conflicts</span> });
  if (checks)
    parts.push({
      key: "k",
      node: (
        <span className={checks.tone}>
          {checks.text}
          {optional}
        </span>
      ),
    });
  else if (checksWait !== null)
    parts.push({ key: "w", node: <span title={CHECKS_WAIT_WHY}>{checksWaitText(checksWait)}</span> });
  if (review)
    parts.push({ key: "r", node: <span className={REVIEW_TONE[snapshot?.reviewDecision ?? ""]}>{review}</span> });
  // The warning under the line may say it already, with why.
  const blocked =
    link.ref && blocker?.reason.startsWith(saysBlocked(link.ref.number)) ? null : mergeBlockedLine(snapshot);
  if (blocked) parts.push({ key: "b", node: blocked });
  if (snapshot?.state === "open" && snapshot.autoMerge) parts.push({ key: "a", node: "Auto-merge on" });
  const { primary } = slot;
  return (
    <NowRow
      icon={<GitPullRequestArrowIcon className={state?.tone} />}
      name={named ? title : `Pull request #${link.ref!.number}`}
      title={`${title}\n${link.url}`}
      target={linkProps(link.url)}
      detail={
        <>
          {parts.map((part, index) => (
            <Fragment key={part.key}>
              {index ? " · " : null}
              {part.node}
            </Fragment>
          ))}
        </>
      }
      actions={
        <>
          <EditingControls>
            {primary?.kind === "merge" ? (
              <Button size="xs" variant="outline" onClick={() => openMergePr(task.id, link.id)}>
                <GitMergeIcon />
                {mergeButtonLabel(primary.action)}
              </Button>
            ) : primary?.kind === "fix" ? (
              <Menu>
                <MenuTrigger
                  render={<Button size="xs" variant="outline" title="Start a session to fix this pull request" />}
                >
                  <WrenchIcon />
                  Fix in
                  <ChevronDownIcon className="size-3" />
                </MenuTrigger>
                <MenuPopup align="end">
                  <FixInMenuItems task={task} link={link} />
                </MenuPopup>
              </Menu>
            ) : primary?.kind === "sail" ? (
              <Badge
                variant={primary.state === "fixing" ? "info" : "warning"}
                size="sm"
                title={PR_SAIL_TITLE[primary.state]}
              >
                {PR_SAIL_LABEL[primary.state]}
              </Badge>
            ) : null}
          </EditingControls>
          <span className="-me-1.5 flex items-center">
            <Menu>
              <MenuTrigger render={<Button size="icon-xs" variant="ghost-muted" aria-label="Pull request actions" />}>
                <EllipsisIcon />
              </MenuTrigger>
              <MenuPopup align="end">
                {slot.menu.merge ? (
                  <MenuItem disabled={readOnly} onClick={() => openMergePr(task.id, link.id)}>
                    <GitMergeIcon />
                    {mergeButtonLabel(slot.menu.merge)}
                  </MenuItem>
                ) : null}
                {slot.menu.fix ? (
                  <MenuSub>
                    <MenuSubTrigger disabled={readOnly}>
                      <WrenchIcon />
                      Fix in
                    </MenuSubTrigger>
                    <MenuSubPopup>
                      <FixInMenuItems task={task} link={link} />
                    </MenuSubPopup>
                  </MenuSub>
                ) : null}
                {prMergeAction(task.status, snapshot) === "armed" ? (
                  <MenuItem
                    disabled={disabling || readOnly}
                    onClick={() => mergePr({ linkId: link.id, action: "disable_auto" })}
                  >
                    <GitMergeIcon />
                    Disable auto-merge
                  </MenuItem>
                ) : null}
                {flags.map((flag) => (
                  <MenuItem
                    key={flag.key}
                    disabled={readOnly}
                    title="Hide this flag. It comes back if what raised it changes."
                    onClick={() => dismiss({ taskId: task.id, key: flag.key })}
                  >
                    <BellOffIcon />
                    Dismiss “{flag.message}”
                  </MenuItem>
                ))}
                {link.ref ? (
                  <MenuItem closeOnClick={false} disabled={refreshing || readOnly} onClick={() => refresh(link.id)}>
                    <RefreshCwIcon className={cn(refreshing && "animate-spin")} />
                    {checkedAgo ? `Refresh, ${checkedAgo}` : "Refresh"}
                  </MenuItem>
                ) : null}
                <MenuItem onClick={() => copyToClipboard(link.url, "URL")}>
                  <CopyIcon />
                  Copy URL
                </MenuItem>
                <RemoveItem onRemove={onRemove} />
              </MenuPopup>
            </Menu>
          </span>
        </>
      }
    >
      {asks.length > 0 ? <SignOffLine taskId={task.id} requests={asks} /> : null}
      {blocker ? (
        <WarningLine>
          <NotMergingText notMerging={blocker} />
        </WarningLine>
      ) : null}
      {/* Under the line, as Fix in is often beside the name and a narrow panel has no room for both. */}
      {handOverLinkId(task.attention, prs) === link.id ? (
        <StuckHandOverButton task={task} className="mt-1 [span+&]:mt-2" />
      ) : null}
    </NowRow>
  );
}
