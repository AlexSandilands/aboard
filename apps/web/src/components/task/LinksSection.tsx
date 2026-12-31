import {
  BRAND,
  classifyLink,
  isMockupLink,
  type AppSettings,
  type T3IntegrationStatus,
  type TaskDetail,
  type TaskLink,
  type TicketSystem,
} from "@repo/contracts";
import { linkProps } from "~/lib/t3Links";
import {
  CircleDotIcon,
  CopyIcon,
  EllipsisIcon,
  GitPullRequestArrowIcon,
  GlobeIcon,
  PencilRulerIcon,
  PlusIcon,
  SquareTerminalIcon,
  TicketIcon,
  Trash2Icon,
} from "lucide-react";
import { useState, type FC, type ReactNode } from "react";

import { copyTaskReference } from "~/components/handoff/HandoffActions";
import { ClaudeAI } from "~/components/handoff/providerIcons";
import { T3Icon } from "~/components/sessions/SessionParts";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { Input } from "~/components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { api } from "~/lib/api";
import { useHoldsDraft } from "~/lib/drafts";
import { useAddLink, useTaskPartEdit } from "~/state/mutations";
import { useSettings, useT3Status } from "~/state/queries";
import { copyToClipboard } from "./InlineInput";
import {
  CLAUDE_ARTIFACT_LABEL,
  describeLinkInput,
  hostnameOf,
  ISSUE_STATE,
  isClaudeArtifactUrl,
  groupLinks,
  unrecognisedLinkHint,
  ticketLinkHref,
  type PlainLink,
} from "./links.logic";
import { ADD_ROW, OneRow } from "~/components/shared/OneRow";
import { TaskSection } from "./TaskSection";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { useReadOnly } from "~/state/connection";

export const T3_UNDETECTED: T3IntegrationStatus = {
  detected: false,
  origin: null,
  environmentId: null,
  label: null,
  liveStatus: "off",
  error: null,
};

// PR state colours from T3 (pullRequest/pullRequestIcons.tsx).
export const PR_STATE: Record<"open" | "draft" | "closed" | "merged", { label: string; tone: string }> = {
  open: { label: "Open", tone: "text-success-foreground dark:text-emerald-300/90" },
  draft: { label: "Draft", tone: "text-muted-foreground dark:text-zinc-400/80" },
  closed: { label: "Closed", tone: "text-error-foreground dark:text-red-300/90" },
  merged: { label: "Merged", tone: "text-important-foreground dark:text-violet-300/90" },
};

export const LINK_KIND_ICON: Record<TaskLink["kind"], FC<{ className?: string }>> = {
  pr: GitPullRequestArrowIcon,
  ticket: TicketIcon,
  t3_thread: T3Icon,
  issue: CircleDotIcon,
  agent_session: SquareTerminalIcon,
  url: GlobeIcon,
};

/** The icon for a URL link: the Claude mark for a published Claude artifact, a globe for anything else. */
export function UrlIcon({ url, className }: { url: string; className?: string }) {
  return isClaudeArtifactUrl(url) ? <ClaudeAI className={className} /> : <GlobeIcon className={className} />;
}

/** Removes a link from the task, which shows at once. */
export function useRemoveTaskLink(taskId: string) {
  const { mutate: edit } = useTaskPartEdit(taskId);
  return (linkId: string) =>
    edit({
      send: () => api(`/api/links/${encodeURIComponent(linkId)}`, { method: "DELETE" }),
      show: (detail) => ({ ...detail, links: detail.links.filter((l) => l.id !== linkId) }),
    });
}

/** Issues, tickets and URLs. Pull requests are in Now, and the task's threads and agent sessions in Sessions. */
export function LinksSection({ task }: { task: TaskDetail }) {
  const settings = useSettings().data;
  const remove = useRemoveTaskLink(task.id);
  const t3 = useT3Status() ?? T3_UNDETECTED;
  const links = groupLinks(task.links).links.filter((link) => link.kind !== "pr");

  return (
    <TaskSection
      title="Links"
      actions={
        <Button
          size="xs"
          variant="ghost-muted"
          title="Copy the task's title, board link and get_task call, to start a new session on it"
          onClick={() => copyTaskReference(task)}
        >
          <CopyIcon />
          Copy {BRAND.id} link
        </Button>
      }
    >
      <div>
        {links.map((link) => (
          <LinkRow key={link.id} link={link} settings={settings} onRemove={() => remove(link.id)} />
        ))}
        <EditingControls>
          <AddLinkPopover taskId={task.id} ticketSystems={settings?.ticketSystems ?? []} t3={t3} />
        </EditingControls>
      </div>
    </TaskSection>
  );
}

type OtherLink = Exclude<PlainLink, { kind: "pr" }>;

/** A link: what it is called, and on the right what it belongs to, or an issue's state. */
function LinkRow({
  link,
  settings,
  onRemove,
}: {
  link: OtherLink;
  settings: AppSettings | undefined;
  onRemove: () => void;
}) {
  const row = linkRow(link, settings);
  return (
    <OneRow
      icon={row.icon}
      title={row.title}
      name={<span className="block truncate">{row.name}</span>}
      {...(row.href ? { target: linkProps(row.href) } : {})}
      end={row.end}
      menu={
        <Menu>
          <MenuTrigger render={<Button size="icon-xs" variant="ghost-muted" aria-label="Link actions" />}>
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem
              onClick={() =>
                link.kind === "ticket" ? copyToClipboard(link.ref.key, "Ticket key") : copyToClipboard(link.url, "URL")
              }
            >
              <CopyIcon />
              {link.kind === "ticket" ? "Copy key" : "Copy URL"}
            </MenuItem>
            <RemoveItem onRemove={onRemove} />
          </MenuPopup>
        </Menu>
      }
    />
  );
}

function linkRow(
  link: OtherLink,
  settings: AppSettings | undefined,
): { icon: ReactNode; title: string; name: string; href: string | null; end: string | null } {
  switch (link.kind) {
    case "ticket": {
      const href = ticketLinkHref(link, settings?.ticketSystems);
      const system = settings?.ticketSystems.find((s) => s.id === link.ref.system)?.name ?? link.ref.system;
      const name = [link.ref.key, link.label].filter(Boolean).join(" · ");
      return { icon: <TicketIcon />, title: `${system}: ${href ?? link.ref.key}`, name, href, end: system };
    }
    case "issue": {
      const state = link.snapshot ? ISSUE_STATE[link.snapshot.state] : null;
      return {
        icon: <CircleDotIcon className={state?.tone} />,
        title: state ? `${state.label} issue · ${link.url}` : link.url,
        name: `#${link.ref.number} · ${link.snapshot?.title ?? link.label ?? link.ref.repo}`,
        href: link.url,
        end: state?.label ?? null,
      };
    }
    case "url": {
      const artifact = isClaudeArtifactUrl(link.url);
      if (isMockupLink(link)) {
        // Its name says what it is, and the right edge where it goes.
        const end = artifact ? "Artifact" : hostnameOf(link.url);
        return { icon: <PencilRulerIcon />, title: link.url, name: link.label ?? "", href: link.url, end };
      }
      return {
        icon: <UrlIcon url={link.url} />,
        title: link.url,
        name: link.label ?? (artifact ? CLAUDE_ARTIFACT_LABEL : (hostnameOf(link.url) ?? link.url)),
        href: link.url,
        // Tells an artifact from a Claude Code session, which wears the same mark.
        end: artifact ? "Artifact" : null,
      };
    }
  }
}

export function RemoveItem({ onRemove }: { onRemove: () => void }) {
  const readOnly = useReadOnly();
  return (
    <>
      <MenuSeparator />
      <MenuItem variant="destructive" disabled={readOnly} onClick={onRemove}>
        <Trash2Icon />
        Remove link
      </MenuItem>
    </>
  );
}

export function AddLinkPopover({
  taskId,
  ticketSystems,
  t3,
}: {
  taskId: string;
  ticketSystems: readonly TicketSystem[];
  t3: T3IntegrationStatus;
}) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  useHoldsDraft(value.trim() !== "");
  const { mutate: addLink, isPending } = useAddLink();
  const classified = classifyLink(value, { ticketSystems, t3 });
  const preview = describeLinkInput(classified, ticketSystems);
  const PreviewIcon = preview ? LINK_KIND_ICON[preview.kind] : null;

  const submit = () => {
    if (!classified || isPending) return;
    addLink(
      { taskId, value: value.trim() },
      {
        onSuccess: () => {
          setValue("");
          setOpen(false);
        },
      },
    );
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setValue("");
      }}
    >
      <PopoverTrigger className={ADD_ROW}>
        <PlusIcon />
        Add link
      </PopoverTrigger>
      <PopoverPopup align="start" width="md" padding="compact">
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <Input
            autoFocus
            aria-label="Link"
            size="sm"
            value={value}
            readOnly={isPending}
            placeholder="Paste a PR, ticket key, T3 thread or URL"
            onChange={(event) => setValue(event.currentTarget.value)}
          />
          <div className="flex min-h-5 items-center gap-1.5 text-xs text-muted-foreground">
            {preview && PreviewIcon ? (
              <>
                {classified?.kind === "url" ? (
                  <UrlIcon url={classified.url} className="size-3.5 shrink-0" />
                ) : (
                  <PreviewIcon className="size-3.5 shrink-0" />
                )}
                <span className="min-w-0 truncate text-foreground/80">{preview.label}</span>
                {isPending ? (
                  <Spinner size="sm" className="ms-auto shrink-0" aria-label="Adding the link" />
                ) : (
                  <span className="ms-auto shrink-0">Enter to add</span>
                )}
              </>
            ) : value.trim() ? (
              <span>{unrecognisedLinkHint(value, t3)}</span>
            ) : (
              <span>Detects GitHub PRs, ticket keys, T3 Code threads and URLs.</span>
            )}
          </div>
        </form>
      </PopoverPopup>
    </Popover>
  );
}
