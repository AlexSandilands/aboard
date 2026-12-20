// Settings → Agents → Skills: the skills the board holds and sends to every machine (docs/features/mcp.md#the-boards-skills).
// The same split card as Providers: the skills down the left in groups (built in, yours, from automations), the
// selected one's text and its switch on each machine on the right. Under it, how each machine stands with them, and
// the AGENTS.md snippet for agents that read no skills.
import {
  BOARD_AGENTS_SNIPPET,
  parseSkillFrontmatter,
  type BoardSkill,
  type MachineSkillMode,
  type MachineSkillSync,
} from "@repo/contracts";
import { BookOpenIcon, FileUpIcon, PlusIcon } from "lucide-react";
import { useRef, useState } from "react";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { cn } from "~/lib/utils";
import {
  useAddSkill,
  useRemoveSkill,
  useSetMachineSkill,
  useSkillLibrary,
  useSkillSync,
  useSyncMachineSkills,
  useUpdateSkill,
} from "~/state/skills";
import { useSettingsNav } from "~/state/ui";
import { useFleet } from "~/state/fleet";
import {
  SETTINGS_PICKER_WIDTH,
  SettingsNote,
  SettingsRow,
  SettingsSection,
  SettingsSectionHeader,
  SettingsSubsection,
  StatusDot,
} from "../shell/settingsLayout";
import {
  DetailBody,
  DetailHeader,
  DetailSection,
  SplitCard,
  SplitList,
  SplitListAction,
  SplitListGroup,
  SplitListItem,
} from "./SplitCard";
import { differing, machineMode, pickedSkill, skillGroups, skillOfTarget, skillRowId, syncLine } from "./skills.logic";

const NO_SKILLS: BoardSkill[] = [];
const NO_SYNCS: MachineSkillSync[] = [];

const SOURCE_LINES: Record<BoardSkill["source"], string> = {
  builtin: "Comes with the app, and changes with each update.",
  user: "Yours: added here.",
  automation: "Brought by an automation you imported or said yes to.",
};

const MODES: ReadonlyArray<{ value: MachineSkillMode; label: string }> = [
  { value: "default", label: "The board's text" },
  { value: "off", label: "Off" },
  { value: "override", label: "Its own text" },
];

export function SkillsSection() {
  const skills = useSkillLibrary().data ?? NO_SKILLS;
  const syncs = useSkillSync().data ?? NO_SYNCS;
  const [adding, setAdding] = useState(false);
  const [picked, setPicked] = useState<string | null>(() =>
    skillOfTarget(decodeURIComponent(window.location.hash.slice(1))),
  );
  // A link to one skill (search, a run's skill) picks it.
  const target = useSettingsNav((s) => s.scrollTarget);
  const [followed, setFollowed] = useState<number | null>(null);
  if (target && target.nonce !== followed) {
    setFollowed(target.nonce);
    const name = skillOfTarget(target.id);
    if (name) setPicked(name);
  }
  const selected = pickedSkill(skills, picked);

  return (
    <SettingsSubsection id="agents.skills">
      <section id="agents.skills.library" className="scroll-mt-4 space-y-2.5">
        <SettingsSectionHeader title="Skills" />
        <SplitCard
          list={
            <SplitList label="The board's skills">
              {skillGroups(skills).map((group) => (
                <SplitListGroup key={group.source} label={group.label}>
                  {group.skills.map((skill) => (
                    <SplitListItem
                      key={skill.name}
                      id={skillRowId(skill.name)}
                      icon={<BookOpenIcon aria-hidden className="size-4 text-muted-foreground" />}
                      title={skill.name}
                      subtitle={skill.description ?? undefined}
                      selected={selected?.name === skill.name}
                      onSelect={() => setPicked(skill.name)}
                    />
                  ))}
                </SplitListGroup>
              ))}
              <SplitListAction
                icon={<PlusIcon className="size-4" />}
                label="Add skill"
                onClick={() => setAdding(true)}
              />
            </SplitList>
          }
        >
          {selected ? (
            <SkillDetail key={selected.name} skill={selected} syncs={syncs} onRemoved={() => setPicked(null)} />
          ) : (
            <SettingsNote>Loading the board's skills…</SettingsNote>
          )}
        </SplitCard>
      </section>
      <MachinesSection syncs={syncs} />
      <SettingsSection id="agents.skills.snippet" title="For agents without skills">
        <SettingsRow
          title="AGENTS.md snippet"
          description="For an agent that reads no skills: paste it into your AGENTS.md. It lives in your own file, so the board can't keep it current."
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
      <AddSkillDialog
        open={adding}
        onOpenChange={setAdding}
        onAdded={(name) => {
          setPicked(name);
          setAdding(false);
        }}
      />
    </SettingsSubsection>
  );
}

function SkillDetail({
  skill,
  syncs,
  onRemoved,
}: {
  skill: BoardSkill;
  syncs: readonly MachineSkillSync[];
  onRemoved: () => void;
}) {
  const update = useUpdateSkill();
  const remove = useRemoveSkill();
  const [text, setText] = useState(skill.body);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const builtin = skill.source === "builtin";
  const dirty = text !== skill.body;
  return (
    <DetailBody>
      <DetailHeader
        icon={<BookOpenIcon aria-hidden className="size-5 text-muted-foreground" />}
        title={skill.name}
        subtitle={SOURCE_LINES[skill.source]}
        actions={
          builtin ? null : (
            <Button size="xs" variant="ghost" onClick={() => setConfirmDelete(true)}>
              Delete
            </Button>
          )
        }
      />
      <DetailSection
        title="Text"
        info="Its SKILL.md. Every machine gets it in the skills folder of each agent app switched on, unless the machine has it off or has its own text."
      >
        {builtin ? (
          <pre className="max-h-80 overflow-auto px-3 py-3 font-mono text-2xs whitespace-pre-wrap [overflow-wrap:anywhere] text-foreground/85 sm:px-4">
            {skill.body}
          </pre>
        ) : (
          <div className="space-y-2 px-3 py-3 sm:px-4">
            <Textarea
              aria-label={`${skill.name}'s SKILL.md`}
              className="font-mono text-xs"
              rows={12}
              value={text}
              onChange={(event) => setText(event.currentTarget.value)}
            />
            <div className="flex justify-end gap-2">
              <Button size="xs" variant="ghost" disabled={!dirty} onClick={() => setText(skill.body)}>
                Discard
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={!dirty || update.isPending}
                onClick={() => update.mutate({ name: skill.name, body: text })}
              >
                Save
              </Button>
            </div>
          </div>
        )}
      </DetailSection>
      {syncs.length > 0 ? (
        <DetailSection
          title="On each machine"
          info="Off takes it away there at the next sync; its own text goes there in place of the board's."
        >
          {syncs.map((sync) => (
            <MachineSkillRow key={sync.machineId} sync={sync} skill={skill} />
          ))}
        </DetailSection>
      ) : null}
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete ${skill.name}?`}
        description="It is taken away from every machine at the next sync, except a copy changed there by hand. An automation that names it runs without it."
        confirmLabel="Delete"
        onConfirm={() => remove.mutate(skill.name, { onSuccess: onRemoved })}
      />
    </DetailBody>
  );
}

function MachineSkillRow({ sync, skill }: { sync: MachineSkillSync; skill: BoardSkill }) {
  const set = useSetMachineSkill();
  const chosen = machineMode(sync, skill.name);
  const [text, setText] = useState(chosen.body ?? skill.body);
  const choose = (mode: MachineSkillMode) => {
    if (mode === "override") {
      set.mutate({ machineId: sync.machineId, name: skill.name, mode, body: chosen.body ?? skill.body });
    } else set.mutate({ machineId: sync.machineId, name: skill.name, mode });
  };
  return (
    <SettingsRow
      title={sync.machineName}
      control={
        <Select
          items={MODES}
          value={chosen.mode}
          onValueChange={(value) => {
            const mode = MODES.find((m) => m.value === value)?.value;
            if (mode && mode !== chosen.mode) choose(mode);
          }}
        >
          <SelectTrigger
            size="sm"
            className={cn("w-full min-w-0", SETTINGS_PICKER_WIDTH)}
            aria-label={`${skill.name} on ${sync.machineName}`}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {MODES.map((mode) => (
              <SelectItem key={mode.value} value={mode.value}>
                {mode.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    >
      {chosen.mode === "override" ? (
        <div className="mt-2 space-y-2">
          <Textarea
            aria-label={`${skill.name}'s SKILL.md on ${sync.machineName}`}
            className="font-mono text-xs"
            rows={8}
            value={text}
            onChange={(event) => setText(event.currentTarget.value)}
          />
          <div className="flex justify-end">
            <Button
              size="xs"
              variant="outline"
              disabled={text === chosen.body || set.isPending}
              onClick={() => set.mutate({ machineId: sync.machineId, name: skill.name, mode: "override", body: text })}
            >
              Save
            </Button>
          </div>
        </div>
      ) : null}
    </SettingsRow>
  );
}

function MachinesSection({ syncs }: { syncs: readonly MachineSkillSync[] }) {
  return (
    <SettingsSection id="agents.skills.machines" title="Machines">
      {syncs.length === 0 ? (
        <SettingsNote>No machines yet: each gets the board's skills once it connects.</SettingsNote>
      ) : (
        syncs.map((sync) => <MachineSyncRow key={sync.machineId} sync={sync} />)
      )}
    </SettingsSection>
  );
}

function MachineSyncRow({ sync }: { sync: MachineSkillSync }) {
  const run = useSyncMachineSkills();
  const connected = useFleet().data?.machines.find((m) => m.id === sync.machineId)?.connection === "connected";
  const line = syncLine(sync, connected);
  const changed = differing(sync);
  const busy = run.isPending || sync.state === "syncing";
  return (
    <SettingsRow
      id={`agents.skills.machine-${sync.machineId}`}
      title={sync.machineName}
      status={
        // Not a StatusLine: that breaks anywhere, for paths, and puts the dot on a line of its own when narrow.
        <span className="flex items-start gap-1.5">
          <StatusDot tone={line.tone} label={line.label} className="mt-1" />
          <span className="min-w-0">
            {line.label}
            {sync.syncedAt && sync.state !== "syncing" ? ` · synced ${formatRelativeTimeLabel(sync.syncedAt)}` : ""}
          </span>
        </span>
      }
      control={
        <Button
          size="sm"
          variant="outline"
          disabled={busy || sync.state === "unsupported"}
          onClick={() => run.mutate({ machineId: sync.machineId })}
        >
          {busy ? "Syncing…" : "Sync now"}
        </Button>
      }
    >
      {changed.length > 0 ? (
        <ul className="mt-2 space-y-1.5">
          {changed.map(({ name, where }) => (
            <li key={name} className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="min-w-0 [overflow-wrap:anywhere]">
                <span className="font-medium">{name}</span>{" "}
                <span className="text-muted-foreground">
                  was changed in {where.join(", ")}: the board leaves it as it is.
                </span>
              </span>
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => run.mutate({ machineId: sync.machineId, overwrite: [name] })}
              >
                Overwrite
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </SettingsRow>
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
          <DialogDescription>
            Paste a SKILL.md or pick the file. The board keeps it and installs it on every machine.
          </DialogDescription>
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
            disabled={body.trim().length === 0 || add.isPending}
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
