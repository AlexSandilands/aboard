import { type CortexUpdate, updateSteps } from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { latestLines } from "../../logging.ts";
import { cortexUpdate, startCortexUpdate } from "../../updates/ask.ts";
import { ago, commandWord, lines, plural, waitUntil } from "../text.ts";
import { action, type CommandOn } from "../types.ts";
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
  const newer = release
    ? lines(
        `v${release.version} is out, released ${ago(release.publishedAt)}: ${release.url}`,
        !progressText(update) &&
          (updatesItself && !outcome?.needsImage
            ? `${commandWord(on, "cortex update")} installs it.`
            : stepsText(update)),
      )
    : runBy === "source"
      ? "It runs from source, so there is no release to update to."
      : runBy === "desktop"
        ? "It updates with the desktop app, on the computer it runs on."
        : upcoming
          ? `v${upcoming.version} is out: ${upcoming.url}\nIt can be installed ${waitUntil(upcoming.installableAt)}.`
          : checkedAt
            ? `No newer version is out. Checked ${ago(checkedAt)}.`
            : "Whether a newer version is out isn't known: Check for new versions is off, or GitHub hasn't answered yet.";
  return lines(`Cortex v${version}`, progressText(update), failed, newer);
}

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

  action("logs", {
    run: ({ lines: count = 100, search }) => ({ lines: latestLines({ lines: count, search }) }),
    text: ({ lines: all }) => (all.length === 0 ? "No lines." : all.join("\n")),
  }),
];
