import { type CortexUpdate, sameTimeZone, updateSteps } from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { latestLines } from "../../logging.ts";
import type { Services } from "../../services/types.ts";
import { cortexUpdate, startCortexUpdate } from "../../updates/ask.ts";
import { ago, commandWord, lines, plural } from "../text.ts";
import { action, type CommandOn } from "../types.ts";
import { machineNamed } from "./machines.ts";
import { serverOf } from "./server.ts";

const stepsText = (update: CortexUpdate): string =>
  updateSteps(update)
    .map(({ text, command, link }) => lines(text, command && `  ${command}`, link && `  ${link.href}`))
    .join("\n");

const updateOf = (on: CommandOn, insiders = false): Promise<CortexUpdate> => cortexUpdate(serverOf(on), { insiders });

function progressText({ progress }: CortexUpdate): string | null {
  if (!progress) return null;
  const to = `v${progress.version}`;
  if (progress.state === "downloading") return `Updating: downloading ${to}.`;
  if (progress.state === "restarting") return `Updating: restarting with ${to}.`;
  return lines(
    `Updating: ${to} is ready, and waits for ${plural(progress.waitingFor.length, "run")} to end.`,
    ...progress.waitingFor.map((w) => `  ${w}`),
  );
}

function versionText(update: CortexUpdate, on: CommandOn): string {
  const { version, release, upcoming, runBy, checkedAt, outcome, updatesItself } = update;
  const failed =
    outcome?.result === "failed" &&
    `The update to v${outcome.to} didn't work${outcome.why ? `: ${outcome.why}` : ""}. ${outcome.cameBack ? `v${outcome.from} came back.` : "Nothing has changed."}`;
  const building =
    upcoming &&
    lines(
      `v${upcoming.version} is out, but its files aren't all there yet: ${upcoming.url}`,
      checkedAt && `Checked ${ago(checkedAt)}.`,
    );
  const newer = release
    ? lines(
        `v${release.version} is out, released ${ago(release.publishedAt)}: ${release.url}`,
        !progressText(update) &&
          (updatesItself && !outcome?.needsImage
            ? `${commandWord(on, "cortex update")} installs it.`
            : stepsText(update)),
        building,
      )
    : runBy === "source"
      ? "It runs from source, so there is no release to update to."
      : runBy === "desktop"
        ? "It updates with the desktop app, on the computer it runs on."
        : building
          ? building
          : checkedAt
            ? `No newer version is out. Checked ${ago(checkedAt)}.`
            : "Whether a newer version is out isn't known: Check for new versions is off, or GitHub hasn't answered yet.";
  return lines(`Cortex v${version}`, progressText(update), failed, newer);
}

/** The board whose name is the server's own; every other board is called after it. */
function firstBoard(on: CommandOn): Services {
  const { boards } = serverOf(on);
  const first = boards.readable().find((b) => b.id === boards.firstId());
  if (!first) throw new AppError("CONFLICT", "The board Cortex started with can't be opened, and it has the name");
  refuseReadOnly(first.ctx);
  return first.ctx.services;
}

/** Archived, or on its way to another host: what is written there wouldn't last. */
function refuseReadOnly({ server }: CommandOn["ctx"]): void {
  const refused = server?.readOnly() ?? null;
  if (refused) throw new AppError("CONFLICT", refused);
}

const HAS_NO_NAME = "Give the new name, or --reset for the one Cortex has by itself";

export const cortexActions = [
  action("cortex version", {
    run: ({ insiders }, on) => updateOf(on, insiders),
    text: versionText,
  }),

  action("cortex update", {
    async prepare({ version, insiders }, on) {
      const update = await updateOf(on, insiders);
      if (update.progress) throw new AppError("CONFLICT", progressText(update)!);
      const wanted = version?.replace(/^v/i, "");
      const { release } = wanted && update.release?.version !== wanted ? await updateOf(on, true) : update;
      if (!release || (wanted && release.version !== wanted)) {
        throw new AppError(
          "CONFLICT",
          wanted
            ? `v${wanted} isn't on offer. ${commandWord(on, "cortex version")} shows what is`
            : versionText({ ...update, release: null }, on),
        );
      }
      if (!update.updatesItself || (update.outcome?.needsImage && update.outcome.to === release.version)) {
        throw new AppError("CONFLICT", `Cortex can't install it by itself here.\n${stepsText({ ...update, release })}`);
      }
      return { version: release.version };
    },
    async ask({ version }, on) {
      const update = await updateOf(on);
      return {
        title: `Update Cortex to v${version}?`,
        body: "Cortex waits for the work on its own computer to end, then restarts, mostly within a minute. If the new version doesn't start, the old one comes back.",
        facts: [
          { label: "Now", value: `v${update.version}` },
          { label: "Then", value: `v${version}` },
        ],
        yes: "Update Cortex",
      };
    },
    run: ({ version }, on) => startCortexUpdate(serverOf(on), version),
    text: (update, on) =>
      lines(
        progressText(update) ?? "The update has started.",
        `${commandWord(on, "cortex version")} shows how far it is, and how it ended.`,
      ),
  }),

  action("cortex name", {
    prepare: ({ name, reset = false }, on) => {
      if ((name === undefined) === !reset) throw new AppError("VALIDATION", HAS_NO_NAME);
      const now = firstBoard(on).settings.get();
      if (reset ? now.machineNameIsDefault : now.machineName === name && !now.machineNameIsDefault) {
        throw new AppError("CONFLICT", `It is called ${now.machineName} already`);
      }
      return { ...(name === undefined ? {} : { name }), reset };
    },
    ask: ({ name = null }, on) => {
      const { settings } = firstBoard(on);
      return {
        title: name === null ? "Take back the name Cortex was given?" : `Call Cortex ${name}?`,
        body: "It is what machines and their agents call it. Its address and its boards stay as they are.",
        facts: [
          {
            label: "Name",
            value: `${settings.get().machineName} → ${settings.preview({ machineName: name }).machineName}`,
          },
        ],
        yes: "Rename Cortex",
      };
    },
    run: ({ name = null }, on) => {
      const { settings } = firstBoard(on);
      const was = settings.get().machineName;
      return { was, name: settings.update({ machineName: name }).machineName };
    },
    text: ({ was, name }) => `Cortex is called ${name} now. It was ${was}.`,
  }),

  action("cortex time-zone", {
    prepare: ({ zone }, { ctx, services }) => {
      refuseReadOnly(ctx);
      const { timeZone } = services.settings.get();
      if (timeZone !== null && sameTimeZone(timeZone, zone)) {
        throw new AppError("CONFLICT", `Cortex's clock runs in ${timeZone} already`);
      }
      return { zone };
    },
    ask: ({ zone }, { services }) => ({
      title: `Set Cortex's time zone to ${zone}?`,
      body: "Automations' schedules, recurring tasks and where a day starts go by it on every board, from now on.",
      facts: [{ label: "Time zone", value: `${services.settings.get().timeZone ?? "not set"} → ${zone}` }],
      yes: "Set time zone",
    }),
    run: ({ zone }, { ctx, services }) => {
      refuseReadOnly(ctx);
      const was = services.settings.get().timeZone;
      return { was, zone: services.settings.update({ timeZone: zone }).timeZone ?? zone };
    },
    text: ({ was, zone }) => `Cortex's clock runs in ${zone} now.${was ? ` It was ${was}.` : ""}`,
  }),

  action("logs", {
    run: async ({ machine: named, lines: count = 100, search }, on) => {
      const asked = { lines: count, ...(search === undefined ? {} : { search }) };
      if (named === undefined) return { lines: latestLines(asked) };
      const { id } = machineNamed(on, named);
      return { lines: await on.ctx.integrations.fleet.log(id, asked) };
    },
    text: ({ lines: all }) => (all.length === 0 ? "No lines." : all.join("\n")),
  }),
];
