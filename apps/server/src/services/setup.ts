import { providerActive, type SetupState, type SetupStatus } from "@repo/contracts";
import type { AppContext } from "../app.ts";

// What the setup guide, its button and Settings' dots go by (docs/features/setup-guide.md): whether each thing is really
// there. Read from what the server holds already, as every open board asks: no machine and not GitHub is waited for.

type Setup = Pick<AppContext, "services" | "integrations" | "server">;

const there = (it: boolean): SetupState => (it ? "done" : "missing");

function agents({ services, integrations, server }: Setup): SetupState {
  // One that calls a cloud Cortex itself, with a credential from Devices, needs no machine.
  if (services.devices.list().some((d) => d.kind === "client" && d.lastUsedAt !== null)) return "done";
  const settings = services.settings.get();
  const machines = integrations.boardAccess.list();
  const states = new Set(
    machines.flatMap((m) => m.providers.filter((p) => providerActive(settings, p.provider)).map((p) => p.state)),
  );
  if (states.has("connected")) return "done";
  if (states.has("connecting")) return "unknown";
  // This computer's runner is a moment behind Cortex at a first start.
  const starting = machines.length === 0 && Boolean(server?.ownRunner());
  // One whose CLIs couldn't be read hasn't said what it has either.
  const silent = machines.some((m) => !services.fleet.report(m.machineId).providers?.ok);
  return starting || silent ? "unknown" : "missing";
}

function github({ integrations }: Setup): SetupState {
  const hosts = integrations.gitHostStatuses();
  if (hosts.some((h) => h.authenticated)) return "done";
  // No error and no login is a status that hasn't been read yet.
  return hosts.some((h) => h.error === null) ? "unknown" : "missing";
}

function projects({ services, server }: Setup): SetupState {
  const boards = [services, ...(server?.others() ?? []).map((other) => other.services)];
  return there(
    boards.some(({ projects: each }) => {
      const general = each.findGeneral()?.id;
      return each.list().some((p) => p.id !== general);
    }),
  );
}

function sail({ services }: Setup): SetupState {
  const everywhere = services.sail
    .modes()
    .some((row) => row.scopeKind === "board" && (row.mode === "on" || row.mode === "preview"));
  // By `ownOn`: the switch of an archived project or epic stays on and runs nothing.
  return there(everywhere || services.sail.ownOn().size > 0 || services.sail.elsewhere().length > 0);
}

function backup({ server }: Setup): SetupState {
  const backups = server?.backup();
  return backups ? there(backups.keeps()) : "unknown";
}

export const setupStatus = (ctx: Setup): SetupStatus => ({
  agents: agents(ctx),
  github: github(ctx),
  projects: projects(ctx),
  sail: sail(ctx),
  backup: backup(ctx),
});
