import { AgentHarness, mcpProviderOf, PROVIDERS, type AppSettings, type TicketSystem } from "@repo/contracts";
import { FileTextIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { MachinePicker } from "~/components/machines/MachinePicker";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { useFleet } from "~/state/fleet";
import { useUserMcpServers } from "~/state/queries";
import { DetailBody, DetailHeader, DetailSection, SplitBack } from "../agents/SplitCard";
import { parseToolList } from "../issueImport.logic";
import { mcpProviderItems, serversMissing } from "../providers.logic";
import { BlurInput } from "../shell/BlurInput";
import { SettingsRow, StatusDot } from "../shell/settingsLayout";
import { changeAddress, changeKeys, keysOf, readKeys } from "../ticketPatterns.logic";
import { Advanced, SourceTile } from "./marks";

/** The provider select's value for "follow the board's choice". */
const BOARD = "board";

/**
 * One issue tracker (docs/features/ticket-systems.md): its project keys and an issue's address, which write its
 * patterns, and how its issues are read. Each field saves on blur.
 */
export function TrackerDetail({
  system,
  settings,
  onBack,
  onPatch,
  onRemove,
}: {
  system: TicketSystem;
  settings: Pick<AppSettings, "providers" | "mcpProvider">;
  onBack: () => void;
  onPatch: (change: Partial<Omit<TicketSystem, "id">>) => void;
  onRemove: () => void;
}) {
  const [removing, setRemoving] = useState(false);
  const [editing, setEditing] = useState(false);
  const machines = useFleet().data?.machines ?? [];
  const keys = keysOf(system.keyPattern);
  // With one machine there is nothing to pick, unless what was picked is another that has left.
  const picksMachine = machines.length > 1 || (system.importMachine ?? machines[0]?.id) !== machines[0]?.id;

  const board = mcpProviderOf({}, settings)?.provider;
  const items = [
    { value: BOARD, label: board ? `Board's choice (${PROVIDERS[board].label})` : "Board's choice" },
    ...mcpProviderItems(settings),
  ];
  if (system.mcpProvider && !items.some((item) => item.value === system.mcpProvider)) {
    items.push({ value: system.mcpProvider, label: `${PROVIDERS[system.mcpProvider].label} (off)` });
  }
  // The provider whose MCP servers read this tracker's issues, and the servers its tools name that it doesn't list.
  const runsOn = system.mcpProvider ?? board;
  const listed = useUserMcpServers(system.importTools.length > 0 ? (runsOn ?? null) : null).data?.servers;
  const missing = serversMissing(system.importTools, listed);

  // Keyed by the stored value, so a field shows what was saved once the settings come back.
  const pattern = (field: "keyPattern" | "urlPattern", label: string) => (
    <BlurInput
      key={system[field] ?? ""}
      aria-label={`${system.name} ${label}`}
      size="sm"
      className="font-mono sm:w-72"
      value={system[field] ?? ""}
      onSave={(next) => onPatch({ [field]: next.trim() })}
    />
  );
  return (
    <DetailBody>
      <SplitBack label="Source control & issues" onBack={onBack} />
      <EditingControls>
        <DetailHeader
          icon={<SourceTile kind="tracker" large />}
          title={system.name}
          subtitle="Turns its issue keys into links, and issues into tasks."
          actions={
            <Button size="xs" variant="ghost-destructive" onClick={() => setRemoving(true)}>
              <Trash2Icon />
              Remove
            </Button>
          }
        />
        <DetailSection title="Links">
          <SettingsRow
            title="Name"
            control={
              <BlurInput
                key={system.name}
                aria-label={`${system.name} name`}
                size="sm"
                className="sm:w-72"
                value={system.name}
                onSave={(next) => {
                  if (!next.trim()) return false;
                  onPatch({ name: next.trim() });
                }}
              />
            }
          />
          <SettingsRow
            title="Project keys"
            description={
              keys === null
                ? "Set by your own pattern, under Advanced."
                : "The letters before the number, with commas between. Leave it empty for any."
            }
            control={
              <BlurInput
                key={keys?.join() ?? "custom"}
                aria-label={`${system.name} project keys`}
                size="sm"
                className="sm:w-72"
                disabled={keys === null}
                placeholder={keys === null ? "Custom" : "Any"}
                value={keys?.join(", ") ?? ""}
                onSave={(next) => {
                  const read = readKeys(next);
                  // Nothing in it reads as a key: not the same as asking for any.
                  if (next.trim() && read.length === 0) return false;
                  onPatch(changeKeys(system, read));
                }}
              />
            }
          />
          <SettingsRow
            title="Address of an issue"
            description="With {key} where the issue's key goes."
            control={
              <BlurInput
                key={system.linkTemplate ?? ""}
                aria-label={`${system.name} address`}
                size="sm"
                className="sm:w-72"
                placeholder="https://example.com/browse/{key}"
                value={system.linkTemplate ?? ""}
                onSave={(next) => onPatch(changeAddress(system, next.trim()))}
              />
            }
          />
          <SettingsRow
            title="Link keys in titles"
            description="A key in a task's title becomes a link by itself."
            control={
              <Switch
                aria-label={`${system.name}: link keys in titles`}
                checked={system.autoLink}
                onCheckedChange={(checked) => onPatch({ autoLink: checked })}
              />
            }
          />
        </DetailSection>
        <DetailSection
          title="Importing"
          info="When you paste an issue as a new task, an agent reads it through your own MCP server for this tracker, and fills the task in."
        >
          <SettingsRow
            title="Tools it may use"
            description="From your MCP server, with commas between. Reading only: anything that looks like a write is refused."
            status={
              missing.length > 0 && runsOn ? (
                <span className="flex items-start gap-1.5">
                  <StatusDot tone="warning" label="Not installed" className="mt-1" />
                  <span>
                    {`${missing.map((s) => `"${s}"`).join(", ")} ${missing.length === 1 ? "isn't" : "aren't"} installed in ${PROVIDERS[runsOn].label}: set ${missing.length === 1 ? "it" : "them"} up there, or pick the provider that has ${missing.length === 1 ? "it" : "them"} under Advanced.`}
                  </span>
                </span>
              ) : null
            }
            control={
              <BlurInput
                key={system.importTools.join()}
                aria-label={`${system.name} import tools`}
                size="sm"
                className="font-mono sm:w-72"
                placeholder="mcp__<server>__<tool>"
                value={system.importTools.join(", ")}
                onSave={(next) => onPatch({ importTools: parseToolList(next) })}
              />
            }
          />
          <SettingsRow
            title="Instructions"
            description={
              <span className="line-clamp-2">
                {system.importInstructions || "None. Say here how to find an epic's issues, if yours needs it."}
              </span>
            }
            control={
              <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
                <FileTextIcon />
                Edit
              </Button>
            }
          />
        </DetailSection>
        <Advanced summary={picksMachine ? "Patterns, provider, machine" : "Patterns, provider"}>
          <SettingsRow
            title="Key pattern"
            description="A regular expression for a whole key. Project keys above writes it for you."
            control={pattern("keyPattern", "key pattern")}
          />
          <SettingsRow
            title="URL pattern"
            description="A regular expression for an issue's address, with the key in its first group."
            control={pattern("urlPattern", "URL pattern")}
          />
          <SettingsRow
            title="Read issues with"
            description="The provider that has the MCP server. Set the server up in that provider's CLI."
            control={
              <Select
                items={items}
                value={system.mcpProvider ?? BOARD}
                onValueChange={(value) => {
                  const parsed = AgentHarness.safeParse(value);
                  onPatch({ mcpProvider: parsed.success ? parsed.data : undefined });
                }}
              >
                <SelectTrigger size="sm" className="sm:w-72" aria-label={`${system.name} provider`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {items.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
          {picksMachine ? (
            <SettingsRow
              title="Read them on"
              description="Any machine whose provider has the MCP server, unless you pick one. An issue waits while that machine is offline."
              control={
                <MachinePicker
                  value={system.importMachine ?? null}
                  onChange={(id) => {
                    if (id !== (system.importMachine ?? null)) onPatch({ importMachine: id ?? undefined });
                  }}
                  anyLabel="Any machine"
                  label={`${system.name} import machine`}
                  className="sm:w-72"
                />
              }
            />
          ) : null}
        </Advanced>
      </EditingControls>
      <Instructions
        key={system.importInstructions}
        system={system}
        open={editing}
        onOpenChange={setEditing}
        onSave={(importInstructions) => onPatch({ importInstructions })}
      />
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title={`Remove ${system.name}?`}
        description="Links already on tasks stay. New keys and addresses no longer become links."
        confirmLabel="Remove"
        onConfirm={onRemove}
      />
    </DetailBody>
  );
}

function Instructions({
  system,
  open,
  onOpenChange,
  onSave,
}: {
  system: TicketSystem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (text: string) => void;
}) {
  const [text, setText] = useState(system.importInstructions);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setText(system.importInstructions);
        onOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>Importing from {system.name}</DialogTitle>
          <DialogDescription>What the agent is told about reading its issues.</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <ScriptEditor language="text" label={`${system.name} import instructions`} value={text} onChange={setText} />
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
          <Button
            disabled={text === system.importInstructions}
            onClick={() => {
              onSave(text);
              onOpenChange(false);
            }}
          >
            Save
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
