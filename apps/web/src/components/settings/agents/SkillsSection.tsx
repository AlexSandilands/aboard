// Settings → Skills: the skills the board holds and sends to every machine (docs/features/mcp.md#the-boards-skills).
// The same split card as Providers: the skills down the left in groups, each with its switch and coloured by where it
// came from, and the picked one on the right, its text behind a button. Under it, the AGENTS.md snippet for agents that
// read no skills.
import {
  BOARD_AGENTS_SNIPPET,
  parseSkillFrontmatter,
  withFrontmatterName,
  type BoardSkill,
  type MachineSkillSync,
} from "@repo/contracts";
import {
  BookOpenIcon,
  BookUserIcon,
  CopyPlusIcon,
  FileTextIcon,
  FileUpIcon,
  PlusIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useRef, useState } from "react";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { SailIcon } from "~/components/sail/SailIcon";
import { ScriptEditor } from "~/components/sail/ScriptEditor";
import { ConfirmDialog } from "~/components/task/ConfirmDialog";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { cn } from "~/lib/utils";
import { useReadOnly } from "~/state/connection";
import { useCustomAutomations } from "~/state/customAutomations";
import { useFleet } from "~/state/fleet";
import { useBoardProjects, useSailOverview, useSailScope, useSettings } from "~/state/queries";
import {
  useAddSkill,
  useKeepMachineSkill,
  useRemoveSkill,
  useSkillLibrary,
  useSkillSync,
  useSwitchSkill,
  useSyncEveryMachine,
  useSyncMachineSkills,
  useUpdateSkill,
} from "~/state/skills";
import { useSettingsNav } from "~/state/ui";
import { CardHeading } from "~/components/shared/CardGroup";
import { SettingsLink, SettingsNote, SettingsRow, SettingsSection, StatusDot } from "../shell/settingsLayout";
import {
  changedOn,
  changedOnText,
  duplicateName,
  keepChoices,
  machineSkillLine,
  pickedSkill,
  showsMachines,
  skillGroups,
  skillOfTarget,
  skillRow,
  skillRowId,
  usedBy,
} from "./skills.logic";
import {
  DetailBody,
  DetailHeader,
  DetailSection,
  SplitBack,
  SplitCard,
  SplitList,
  SplitListAction,
  SplitListGroup,
  SplitListItem,
} from "./SplitCard";
import { MachineRows, MachineRowsTools } from "./MachineRows";
import { NO_ROW_SEARCH, type RowSearch } from "./machineRows.logic";
import { useSplitDetail } from "./useSplitScroll";
import type { SettingId } from "~/components/settings/shell/settingsIndex.logic";

const NO_SKILLS: BoardSkill[] = [];
const NO_SYNCS: MachineSkillSync[] = [];

/** How a skill looks by where it came from, and what that means for it. */
const LOOK: Record<BoardSkill["source"], { icon: typeof BookOpenIcon; tile: string; line: string }> = {
  builtin: {
    icon: BookOpenIcon,
    tile: "bg-info/12 text-info-foreground dark:bg-info/20",
    line: "Comes with the app and updates with it.",
  },
  user: {
    icon: BookUserIcon,
    tile: "bg-success/12 text-success-foreground dark:bg-success/20",
    line: "Yours. Edit it here and every machine gets it.",
  },
  automation: {
    icon: SailIcon,
    tile: "bg-warning/14 text-warning-foreground dark:bg-warning/20",
    line: "Came with an automation. Edit it here and every machine gets it.",
  },
};

function SkillTile({ source, large = false }: { source: BoardSkill["source"]; large?: boolean }) {
  const { icon: Icon, tile } = LOOK[source];
  return (
    <span
      aria-hidden
      className={cn("inline-flex shrink-0 items-center justify-center rounded-lg", large ? "size-10" : "size-7", tile)}
    >
      <Icon className={large ? "size-5" : "size-4"} />
    </span>
  );
}

export function SkillsSection() {
  const skills = useSkillLibrary().data ?? NO_SKILLS;
  const syncs = useSkillSync().data ?? NO_SYNCS;
  const flip = useSwitchSkill();
  const [adding, setAdding] = useState(false);
  const [picked, setPicked] = useState<string | null>(() =>
    skillOfTarget(decodeURIComponent(window.location.hash.slice(1))),
  );
  const split = useSplitDetail(picked !== null);
  const [search, setSearch] = useState(NO_ROW_SEARCH);
  /** Null once the picked one is deleted. */
  const open = (name: string | null) => {
    setPicked(name);
    if (name) split.open();
    else split.back();
  };
  // A link to one skill (search, a run's skill) picks it.
  const target = useSettingsNav((s) => s.scrollTarget);
  const [followed, setFollowed] = useState<number | null>(null);
  if (target && target.nonce !== followed) {
    setFollowed(target.nonce);
    const name = skillOfTarget(target.id);
    if (name) setPicked(name);
    split.follow(name !== null);
  }
  const selected = pickedSkill(skills, picked);

  return (
    <>
      <section id={"agents.skills" satisfies SettingId} className="scroll-mt-4 space-y-2.5">
        <CardHeading
          title="Skills"
          headerAction={
            <EditingControls>
              <SyncButton syncs={syncs} />
            </EditingControls>
          }
        />
        <SplitCard
          detailOpen={split.opened}
          list={
            <div ref={split.list}>
              <SplitList label="Skills">
                {skillGroups(skills).map((group) => (
                  <SplitListGroup key={group.source} label={group.label}>
                    {group.skills.map((skill) => {
                      const changed = skill.on ? changedOn(skill, syncs) : [];
                      return (
                        <SplitListItem
                          key={skill.name}
                          id={skillRowId(skill.name)}
                          icon={<SkillTile source={skill.source} />}
                          title={skill.name}
                          subtitle={
                            changed.length > 0 ? (
                              <span className="text-warning-foreground">{changedOnText(changed)}</span>
                            ) : (
                              (skill.description ?? undefined)
                            )
                          }
                          dimmed={!skill.on}
                          selected={selected?.name === skill.name}
                          onSelect={() => open(skill.name)}
                          trailing={
                            <EditingControls>
                              <Switch
                                size="sm"
                                aria-label={`${skill.name} on`}
                                checked={skill.on}
                                onCheckedChange={(on) => flip.mutate({ name: skill.name, on })}
                              />
                            </EditingControls>
                          }
                        />
                      );
                    })}
                  </SplitListGroup>
                ))}
                <EditingControls className="shrink-0">
                  <SplitListAction
                    icon={<PlusIcon className="size-4" />}
                    label="Add skill"
                    onClick={() => setAdding(true)}
                  />
                </EditingControls>
              </SplitList>
            </div>
          }
        >
          {selected ? (
            <SkillDetail
              key={selected.name}
              skill={selected}
              skills={skills}
              syncs={syncs}
              search={search}
              onSearch={setSearch}
              onPick={open}
              onBack={split.back}
            />
          ) : (
            <SettingsNote>Loading skills…</SettingsNote>
          )}
        </SplitCard>
      </section>
      <AddSkillDialog
        open={adding}
        onOpenChange={setAdding}
        onAdded={(name) => {
          open(name);
          setAdding(false);
        }}
      />
    </>
  );
}

/** For an agent that reads no skills: what to paste into its AGENTS.md. */
export function SkillSnippetSection() {
  return (
    <SettingsSection id="agents.skills.snippet" title="For agents without skills">
      <SettingsRow
        title="AGENTS.md snippet"
        description="Paste it into your AGENTS.md. It lives in your own file, so it doesn't update by itself."
        control={
          <Button
            size="sm"
            variant="outline"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(BOARD_AGENTS_SNIPPET);
                toastManager.add({ type: "success", title: "Copied snippet" });
              } catch {
                toastManager.add({ type: "error", title: "Couldn't copy snippet" });
              }
            }}
          >
            Copy snippet
          </Button>
        }
      />
    </SettingsSection>
  );
}

/** The connected machines' ids, which are the ones that can be synced now. */
function useConnected(): ReadonlySet<string> {
  return new Set((useFleet().data?.machines ?? []).flatMap((m) => (m.connection === "connected" ? [m.id] : [])));
}

function SyncButton({ syncs }: { syncs: readonly MachineSkillSync[] }) {
  const sync = useSyncEveryMachine();
  const connected = useConnected();
  const able = syncs.filter((s) => connected.has(s.machineId) && s.state !== "unsupported").map((s) => s.machineId);
  // The machine longest ago: every other has what changed until then too.
  const last = syncs.flatMap((s) => s.syncedAt ?? []).sort()[0];
  const busy = sync.isPending || syncs.some((s) => s.state === "syncing");
  if (syncs.length === 0) return null;
  return (
    <span className="flex items-center gap-2">
      {last ? (
        <span className="text-xs text-muted-foreground max-sm:hidden">Synced {formatRelativeTimeLabel(last)}</span>
      ) : null}
      <Button
        size="xs"
        variant="ghost-muted"
        className="-me-2"
        disabled={busy || able.length === 0}
        onClick={() => sync.mutate(able)}
      >
        <RefreshCwIcon className={cn(busy && "animate-spin")} />
        Sync now
      </Button>
    </span>
  );
}

/** What uses the skill, from the settings, the projects and Sail's automations. */
function useUsedBy(name: string) {
  const overview = useSailOverview().data;
  return usedBy(name, {
    settings: useSettings().data,
    projects: useBoardProjects() ?? [],
    scope: useSailScope(null).data ?? [],
    titleOf: (key) => overview?.automations.find((a) => a.key === key)?.title ?? key,
    custom: useCustomAutomations().data ?? [],
  });
}

function SkillDetail({
  skill,
  skills,
  syncs,
  search,
  onSearch,
  onPick,
  onBack,
}: {
  skill: BoardSkill;
  skills: readonly BoardSkill[];
  syncs: readonly MachineSkillSync[];
  /** For the machines, once they are many. */
  search: RowSearch;
  onSearch: (search: RowSearch) => void;
  onPick: (name: string | null) => void;
  onBack: () => void;
}) {
  const machines = useFleet().data?.machines;
  const rows = syncs.map((sync) =>
    skillRow(skill, sync, machines?.find((m) => m.id === sync.machineId)?.connection ?? "connecting"),
  );
  const add = useAddSkill();
  const remove = useRemoveSkill();
  const uses = useUsedBy(skill.name);
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const builtin = skill.source === "builtin";
  // The text can be read on a board that takes no edits, so its button isn't among the controls held back.
  const locked = useReadOnly() || builtin;
  const lines = skill.body.trimEnd().split("\n").length;
  const duplicate = () => {
    const name = duplicateName(skill.name, skills);
    add.mutate(
      { name, body: withFrontmatterName(skill.body, name) },
      {
        onSuccess: () => onPick(name),
        onError: (error) =>
          toastManager.add({ type: "error", title: "Couldn't duplicate the skill", description: error.message }),
      },
    );
  };
  return (
    <DetailBody>
      <SplitBack label="Skills" onBack={onBack} />
      <DetailHeader
        icon={<SkillTile source={skill.source} large />}
        title={skill.name}
        subtitle={skill.on ? LOOK[skill.source].line : "Off: taken away from every machine at the next sync."}
        actions={
          <EditingControls>
            <Button size="xs" variant="outline" busy={add.isPending} onClick={duplicate}>
              <CopyPlusIcon />
              Duplicate
            </Button>
            {builtin ? null : (
              <Button size="xs" variant="ghost-destructive" onClick={() => setDeleting(true)}>
                Delete
              </Button>
            )}
          </EditingControls>
        }
      />
      {skill.description ? (
        <p className="px-3 text-sm leading-relaxed text-foreground/85 sm:px-4">{skill.description}</p>
      ) : null}
      <DetailSection title="Skill">
        <SettingsRow
          title="Instructions"
          description={`${lines} ${lines === 1 ? "line" : "lines"}. ${
            builtin
              ? "Duplicate it to make a version of your own."
              : `Changed ${skill.updatedAt ? formatRelativeTimeLabel(skill.updatedAt) : "by you"}.`
          }`}
          control={
            <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
              <FileTextIcon />
              {locked ? "View" : "Edit"}
            </Button>
          }
        />
        {uses.length > 0 ? (
          <SettingsRow
            title="Used by"
            description={uses.map((use, i) => (
              <span key={use.to + use.label}>
                {i > 0 ? ", " : ""}
                <SettingsLink to={use.to} project={use.project}>
                  {use.label}
                </SettingsLink>
              </span>
            ))}
          />
        ) : null}
      </DetailSection>
      {showsMachines(skill, syncs) ? (
        <DetailSection
          title="Machines"
          info="Every machine gets the server's version. A built-in skill changed by hand on a machine is put right at the next sync; one of yours waits for you to choose."
        >
          <MachineRowsTools rows={rows} search={search} onSearch={onSearch} />
          <MachineRows all={rows} rows={rows} search={search}>
            {({ sync }) => <MachineSkillRow key={sync.machineId} sync={sync} skill={skill} />}
          </MachineRows>
        </DetailSection>
      ) : null}
      <SkillTextDialog
        skill={skill}
        open={open}
        onOpenChange={setOpen}
        onDuplicate={() => {
          setOpen(false);
          duplicate();
        }}
      />
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${skill.name}?`}
        description={`It is taken away from every machine at the next sync.${
          uses.length > 0 ? ` ${uses.map((use) => use.label).join(", ")} ${uses.length === 1 ? "uses" : "use"} it.` : ""
        }`}
        confirmLabel="Delete"
        onConfirm={() => remove.mutateAsync(skill.name, { onSuccess: () => onPick(null) })}
      />
    </DetailBody>
  );
}

function MachineSkillRow({ sync, skill }: { sync: MachineSkillSync; skill: BoardSkill }) {
  const run = useSyncMachineSkills();
  const keep = useKeepMachineSkill();
  const connected = useConnected().has(sync.machineId);
  const line = machineSkillLine(skill, sync, connected);
  const busy = run.isPending || keep.isPending || !connected;
  return (
    <SettingsRow
      title={sync.machineName}
      status={
        // Not a StatusLine: that breaks anywhere, for paths, and puts the dot on a line of its own when narrow.
        <span className="flex items-start gap-1.5">
          <StatusDot tone={line.tone} label={line.label} className="mt-1" />
          <span className="min-w-0">{line.label}</span>
        </span>
      }
      control={
        line.changed ? (
          <EditingControls>
            <Button
              size="xs"
              variant="outline"
              busy={run.isPending}
              disabled={busy}
              onClick={() => run.mutate({ machineId: sync.machineId, overwrite: [skill.name] })}
            >
              Use the server's
            </Button>
            {skill.source === "builtin"
              ? null
              : keepChoices(skill, sync).map(({ harness, label }) => (
                  <Button
                    key={harness}
                    size="xs"
                    variant="outline"
                    busy={keep.isPending && keep.variables.harness === harness}
                    disabled={busy}
                    onClick={() => keep.mutate({ machineId: sync.machineId, name: skill.name, harness })}
                  >
                    {label}
                  </Button>
                ))}
          </EditingControls>
        ) : null
      }
    />
  );
}

function SkillTextDialog({
  skill,
  open,
  onOpenChange,
  onDuplicate,
}: {
  skill: BoardSkill;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDuplicate: () => void;
}) {
  const update = useUpdateSkill();
  // What the user typed; null shows the skill as it is, a change made elsewhere meanwhile too.
  const [draft, setDraft] = useState<string | null>(null);
  const builtin = skill.source === "builtin";
  // The window is in a portal, outside the page's EditingControls.
  const readOnly = useReadOnly();
  const text = draft ?? skill.body;
  const show = (next: boolean) => {
    if (!next) setDraft(null);
    onOpenChange(next);
  };
  return (
    <Dialog open={open} onOpenChange={show}>
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <div className="flex items-center gap-3">
            <SkillTile source={skill.source} />
            <DialogTitle>{skill.name}</DialogTitle>
          </div>
          <DialogDescription>
            {builtin
              ? "Read only: it comes with the app, and each update replaces it."
              : readOnly
                ? "Read only: nothing on this board can be changed right now."
                : "Saved to the server, then sent to every machine."}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <ScriptEditor
            language="markdown"
            readOnly={builtin || readOnly}
            label={`${skill.name} instructions`}
            value={text}
            onChange={setDraft}
          />
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="ghost" />}>{builtin || readOnly ? "Close" : "Cancel"}</DialogClose>
          {builtin ? (
            <Button variant="outline" disabled={readOnly} onClick={onDuplicate}>
              <CopyPlusIcon />
              Duplicate to edit
            </Button>
          ) : readOnly ? null : (
            <Button
              busy={update.isPending}
              disabled={text === skill.body || !text.trim()}
              onClick={() => update.mutate({ name: skill.name, body: text }, { onSuccess: () => show(false) })}
            >
              Save
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function AddSkillDialog({
  open,
  onOpenChange,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdded: (name: string) => void;
}) {
  const add = useAddSkill();
  const [body, setBody] = useState("");
  const [name, setName] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  // The frontmatter names it, unless the user typed a name of their own.
  const named = parseSkillFrontmatter(body).name;
  const reset = () => {
    setBody("");
    setName("");
    add.reset();
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Add a skill</DialogTitle>
          <DialogDescription>Paste a SKILL.md or pick the file. Every machine gets it.</DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInput}
              type="file"
              accept=".md,text/markdown,text/plain"
              className="sr-only"
              aria-label="SKILL.md file"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) void file.text().then(setBody);
              }}
            />
            <Button size="sm" variant="outline" onClick={() => fileInput.current?.click()}>
              <FileUpIcon />
              Choose a file
            </Button>
          </div>
          <Textarea
            aria-label="SKILL.md"
            className="font-mono text-xs"
            rows={12}
            placeholder={"---\nname: triage\ndescription: When to use it\n---\n\nWhat the agent should do."}
            value={body}
            onChange={(event) => setBody(event.currentTarget.value)}
          />
          <Input
            aria-label="Name"
            size="sm"
            placeholder={named ?? "Name, if the file names none"}
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
          />
          {add.error ? (
            <p className="text-xs text-destructive-foreground">
              {add.error instanceof Error ? add.error.message : String(add.error)}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
          <Button
            busy={add.isPending}
            disabled={body.trim().length === 0}
            onClick={() =>
              add.mutate(
                { body, ...(name.trim() ? { name: name.trim() } : {}) },
                {
                  onSuccess: (skill) => {
                    reset();
                    onAdded(skill.name);
                  },
                },
              )
            }
          >
            Add skill
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
