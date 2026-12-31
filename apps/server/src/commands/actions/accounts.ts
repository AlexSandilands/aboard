import {
  gitHostDefinition,
  type MachineProviders,
  PROVIDERS,
  PARTS_ON_CONNECT,
  type ProviderStatus,
  T3_NOT_ANSWERING,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { machineRef } from "../../mcp/machineNames.ts";
import { projectNamed } from "../projects.ts";
import { ago, columns, facts, lines, plural, toType } from "../text.ts";
import { action, type CommandOn } from "../types.ts";

// The providers' programs and T3 Code on the machines, and Cortex's login to GitHub.

const read = async (on: CommandOn, machine: string | undefined, refresh: boolean) =>
  on.ctx.integrations.machineProviders.read({
    ...(machine === undefined ? {} : { machineId: machineRef(on.ctx, machine) }),
    // Not the plans' limits, which start every program: `limits` has those.
    parts: refresh ? PARTS_ON_CONNECT : ["providers"],
    refresh,
  });

const NO_MACHINES = "No machine is connected, and the providers' programs run on machines.";

/** Why what a machine says may be old, or isn't there. */
const standing = ({ state, error, lastSeenAt }: MachineProviders): string | null =>
  state === "live"
    ? null
    : state === "offline"
      ? `offline${lastSeenAt ? `, last seen ${ago(lastSeenAt)}` : ""}`
      : (error ?? "it didn't answer");

/** Whether agents of a program get to the board: that it is in its config says nothing of whether it can. */
function mcpText(mcp: NonNullable<ProviderStatus["mcp"]>): string {
  const says = !mcp.registered
    ? mcp.switchedOff
      ? "the board is switched off in it"
      : "doesn't have the board"
    : mcp.connected === null
      ? "has the board, connection not checked"
      : mcp.connected
        ? "reaches the board"
        : "has the board, but can't connect";
  return mcp.detail && mcp.connected !== true ? `${says} (${mcp.detail.replace(/\.$/, "")})` : says;
}

function programText({ id, cli, mcp, models }: ProviderStatus, on: CommandOn): string[] {
  const setting = on.services.settings.get().providers.find((p) => p.id === id);
  const wrong = cli?.error ?? models?.error ?? null;
  return [
    `  ${PROVIDERS[id].label}`,
    setting ? (setting.enabled ? "on" : "off") : "not added",
    cli?.found ? (cli.version ?? "installed") : "not installed",
    mcp && cli?.found ? mcpText(mcp) : "",
    wrong ?? "",
  ];
}

const programsText = ({ machines }: { machines: MachineProviders[] }, on: CommandOn): string =>
  machines.length === 0
    ? NO_MACHINES
    : machines
        .map((m) => {
          const part = m.report.providers;
          const how = standing(m);
          return lines(
            `${m.machine.name}${how ? ` (${how})` : ""}`,
            part?.ok
              ? columns(part.value.providers.filter((p) => p.cli !== null).map((p) => programText(p, on)))
              : `  ${part ? part.error : "It hasn't said yet"}`,
          );
        })
        .join("\n\n");

const t3Of = (m: MachineProviders): ProviderStatus["t3"] =>
  m.report.providers?.ok ? (m.report.providers.value.providers.find((p) => p.t3 !== null)?.t3 ?? null) : null;

/** The machines a project is set up on, or the one asked for. */
const machinesWith = async (on: CommandOn, projectId: string, machine: string | undefined) => {
  const { fleet } = on.services;
  const { machineProjects } = on.ctx.integrations;
  const machines =
    machine === undefined ? fleet.list() : fleet.list().filter((m) => m.id === machineRef(on.ctx, machine));
  return Promise.all(
    machines.map(async ({ id, name }) => ({ machine: { id, name }, ...(await machineProjects.t3(id, projectId)) })),
  );
};

/** The yes is to the app connected then, not to one connected since. */
type DisconnectAsked = { connection: string | null };

export const accountActions = [
  action("providers list", { run: ({ machine }, on) => read(on, machine, false), text: programsText }),
  action("providers rescan", {
    shared: () => true,
    run: ({ machine }, on) => read(on, machine, true),
    text: programsText,
  }),

  action("github status", {
    run: async (_args, { ctx }) => ({
      app: (await ctx.integrations.githubApp?.status()) ?? { state: "none" as const },
      gh: await ctx.integrations.checkGh(),
    }),
    text: ({ app, gh }) => {
      const signedIn = (gh?.accounts ?? []).filter((a) => a.authenticated);
      return lines(
        app.state === "connected"
          ? lines(
              facts([
                ["GitHub App", `${app.app.name}, of ${app.app.owner}`],
                ["Installed on", app.installations.map((i) => i.account).join(", ") || "no account yet"],
                ["Install it on more", app.app.installUrl],
              ]),
              app.error,
              app.repositories.length > 0 && "\nThis board's repositories:",
              columns(
                app.repositories.map((r) => [
                  `  ${r.repository}`,
                  r.state === "ok"
                    ? r.canMerge
                      ? "can read and merge"
                      : "can read, but not merge"
                    : (r.message ??
                      (r.state === "not_installed" ? "the app isn't installed there" : "couldn't be asked")),
                ]),
              ),
            )
          : app.state === "unreadable"
            ? "The GitHub App can't be read any more: connect it again on the board, in Settings."
            : "No GitHub App is connected.",
        gh &&
          (signedIn.length > 0
            ? `\`gh\` on this server's computer is signed in: ${signedIn.map((a) => `${a.login ?? "somebody"} on ${a.host}`).join(", ")}.${app.state === "connected" ? " The app is used, not `gh`." : ""}`
            : (gh.error ?? `${gitHostDefinition(gh.kind).label}'s \`gh\` isn't signed in on this server's computer.`)),
      );
    },
  }),

  action("github disconnect", {
    prepare: (_args, { ctx }): DisconnectAsked => {
      const { githubApp } = ctx.integrations;
      if (!githubApp || githubApp.connected() === "none") {
        throw new AppError("CONFLICT", "No GitHub App is connected");
      }
      return { connection: githubApp.connection() };
    },
    ask: (_args, { ctx }) => ({
      title: "Disconnect Cortex's GitHub App?",
      body: "Every board loses it: pull requests aren't followed, reviewed or merged by it any more. You connect it again in Settings.",
      facts: [
        { label: "App", value: ctx.integrations.githubApp?.botLogin()?.replace("[bot]", "") ?? "it can't be read" },
      ],
      yes: "Disconnect GitHub",
    }),
    run: ({ connection }, { ctx }) => {
      const { githubApp } = ctx.integrations;
      if (!githubApp || githubApp.connected() === "none") {
        throw new AppError("CONFLICT", "No GitHub App is connected");
      }
      if (githubApp.connection() !== connection) {
        throw new AppError(
          "CONFLICT",
          "Another GitHub App was connected since this was asked. Look again, and ask again",
        );
      }
      githubApp.disconnect();
      return { disconnected: true };
    },
    text: () => "Disconnected. The app stays on GitHub until you delete it there.",
  }),

  action("t3 status", {
    run: async ({ projectId, machine }, on) => {
      const { machines } = await read(on, machine, false);
      const project = projectId === undefined ? null : projectNamed(on.services, projectId);
      return {
        machines: machines.map((m) => ({ machine: m.machine, state: m.state, error: standing(m), t3: t3Of(m) })),
        project: project && {
          id: project.id,
          title: project.title,
          machines: await machinesWith(on, project.id, machine),
        },
      };
    },
    text: ({ machines, project }, on) =>
      machines.length === 0
        ? "No machine is connected, and T3 Code runs on machines."
        : lines(
            columns(
              machines.map(({ machine, error, t3 }) => [
                machine.name,
                !t3
                  ? "it hasn't said"
                  : !t3.detected
                    ? t3.error === T3_NOT_ANSWERING
                      ? "not answering"
                      : "not running"
                    : !t3.tokenSet
                      ? "running, not connected"
                      : t3.liveStatus === "error"
                        ? "connected, with an error"
                        : "connected",
                [error, t3?.error !== T3_NOT_ANSWERING && t3?.error].filter(Boolean).join(". "),
              ]),
            ),
            project && `\n${project.title} in T3 Code:`,
            project &&
              columns(
                project.machines.map((m) => [
                  `  ${m.machine.name}`,
                  m.t3Project ? `there, as ${m.t3Project.title} in ${m.t3Project.path}` : (m.detail ?? "not there"),
                ]),
              ),
            project?.machines.some((m) => m.canAdd) && `${toType(on, `t3 add ${project.id}`)} adds it where it isn't.`,
          ),
  }),

  action("t3 add", {
    run: async ({ projectId, machine }, on) => {
      const project = projectNamed(on.services, projectId);
      const all = await machinesWith(on, project.id, machine);
      const missing = all.filter((m) => m.canAdd);
      if (missing.length === 0) {
        const there = all.filter((m) => m.t3Project !== null);
        if (there.length > 0) {
          throw new AppError("CONFLICT", `T3 Code on ${there.map((m) => m.machine.name).join(", ")} has it already`);
        }
        const why = all.map((m) => `${m.machine.name}: ${m.detail ?? "it can't be added there"}`).join(". ");
        throw new AppError("CONFLICT", why || "No machine is connected");
      }
      const added = await Promise.all(
        missing.map(async ({ machine: at }) => {
          try {
            await on.ctx.integrations.machineProjects.addToT3(at.id, project.id);
            return { machine: at, error: null };
          } catch (error) {
            return { machine: at, error: error instanceof Error ? error.message : String(error) };
          }
        }),
      );
      const failed = added.filter((a) => a.error !== null);
      if (failed.length === added.length) {
        throw new AppError("CONFLICT", failed.map((f) => `${f.machine.name}: ${f.error}`).join(". "));
      }
      return { project: { id: project.id, title: project.title }, added };
    },
    text: ({ project, added }) => {
      const done = added.filter((a) => a.error === null);
      return lines(
        `Added ${project.title} to T3 Code on ${plural(done.length, "machine")}: ${done.map((a) => a.machine.name).join(", ")}.`,
        ...added.filter((a) => a.error !== null).map((a) => `Not on ${a.machine.name}: ${a.error}`),
      );
    },
  }),
];
