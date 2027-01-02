import {
  AGENT_HARNESSES,
  BRAND,
  claimOf,
  T3_THREAD_ENV_VAR,
  type CommandName,
  type CommandArgs,
} from "@repo/contracts";
import { CliError, EXIT, usageError, type Cli, type ExitCode } from "./cli.ts";
import { BeingUpdatedError, createClient, healthOf, unreachable, whyOf } from "./client.ts";
import { completionScript } from "./completion.ts";
import { appHere, appStatus, askApp, checkThemeArgs, lookText, themeText, updateAnswer } from "./desktopApp.ts";
import { follow } from "./follow.ts";
import type { Globals } from "./args.ts";
import { described, help } from "./help.ts";
import {
  currentProfile,
  forgetKey,
  isLoopback,
  keyOf,
  profileFor,
  profileNamed,
  readProfiles,
  removeProfile,
  sameName,
  saveProfile,
  serverUrl,
  switchProfile,
  type Profile,
} from "./profiles.ts";
import { signIn } from "./signIn.ts";
import { askerOf, findTarget, type Asked } from "./target.ts";

// The commands the command line runs itself: about this computer, its profiles, or finding the way (`runs: "cli"`).

/** Those with `runs: "cli"` in the list, which run.test.ts checks. */
type OwnName = Extract<
  CommandName,
  | "login"
  | "logout"
  | `profile ${string}`
  | "doctor"
  | "open"
  | "requests wait"
  | "help"
  | "completion"
  | `app ${string}`
>;

interface On {
  cli: Cli;
  globals: Globals;
  asked: Asked;
  /** Prints the data with `--json`, else the text. */
  show: (data: unknown, text: string) => ExitCode;
}
type Own = { [N in OwnName]: (args: CommandArgs<N>, on: On) => ExitCode | Promise<ExitCode> };

const shownProfile = (profile: Profile, current: Profile | null) => ({
  name: profile.name,
  url: profile.url,
  current: profile === current,
  /** What the key is called on the board, under Sign-in & devices. */
  device: profile.device?.name ?? null,
  key: profile.key?.in ?? null,
});

/** Ends the key of a profile on Cortex. Returns why it couldn't. */
async function endKey(cli: Cli, profile: Profile): Promise<string | null> {
  if (!profile.key) return null;
  try {
    await createClient(cli, { url: profile.url, key: await keyOf(cli, profile), agent: null, via: "cortex" }).endKey();
    return null;
  } catch (error) {
    // Ended there already: that is what was wanted.
    if (error instanceof CliError && error.code === "NOT_SIGNED_IN" && /any more/.test(error.message)) return null;
    return error instanceof Error ? error.message : String(error);
  }
}

const stillThere = (profile: Profile, why: string): string =>
  `The key couldn't be ended on Cortex (${why}). End "${profile.device?.name}" on the board, in Settings under Sign-in & devices.`;

async function forget(cli: Cli, profile: Profile, show: On["show"]): Promise<ExitCode> {
  const why = await endKey(cli, profile);
  await removeProfile(cli, profile);
  if (why) cli.say(stillThere(profile, why));
  return show(
    { profile: profile.name, url: profile.url, keyEnded: why === null },
    why ? `Forgot ${profile.url} on this computer.` : `Signed out of ${profile.url}.`,
  );
}

interface Check {
  name: string;
  ok: boolean;
  says: string;
  /** What to do about it. */
  fix?: string;
}

export const OWN: Own = {
  async login({ server, code = false, name }, { cli, asked, show }) {
    const file = readProfiles(cli);
    const known = asked.profile === undefined ? null : profileNamed(file, asked.profile);
    if (known && name && !sameName(known.name, name)) {
      throw usageError(
        `--profile signs in to ${known.name} again, and --name is for a new profile or another one. Give one of them`,
      );
    }
    const typed = server ?? asked.server;
    const url = typed ? serverUrl(typed) : (known ?? currentProfile(file))?.url;
    if (!url) throw usageError(`Which Cortex? Give its address: ${BRAND.id} login https://cortex.example.com`);
    let health;
    try {
      health = await healthOf(cli, url);
    } catch (error) {
      throw unreachable(url, whyOf(error));
    }
    if (health?.role !== "cortex") {
      throw unreachable(
        url,
        health ? "that is a runner. Give the address of the Cortex it works for" : `that isn't ${BRAND.name}`,
      );
    }
    const as = name ?? known?.name;
    const old = profileFor(file, url, as);
    if (old && old.url !== url) {
      throw usageError(
        `The profile ${old.name} is for ${old.url}. Choose another --name, or remove it first with \`profile remove ${old.name}\``,
      );
    }

    /** Ends the key of the profile that the new one took the place of, now that the new one is kept. */
    const endReplaced = async (replaced: Profile | null): Promise<void> => {
      if (!replaced) return;
      const why = await endKey(cli, replaced);
      await forgetKey(cli, replaced);
      if (why) cli.say(stillThere(replaced, why));
    };
    // This computer's own Cortex, signed in to by being on it, takes any caller here as the owner.
    if (isLoopback(url) && (await needsNoKey(cli, url))) {
      const { profile, replaced } = await saveProfile(cli, { name: as, url, device: null, key: null });
      await endReplaced(replaced);
      return show(
        { profile: profile.name, url, key: null },
        `${url} needs no key on this computer. Commands go there now, as profile ${profile.name}.`,
      );
    }
    if (url.startsWith("http:") && !isLoopback(url)) {
      cli.say(
        `${url} isn't encrypted: whoever is on the network between can read the key. Use an https address if there is one.`,
      );
    }
    const signedIn = await signIn(cli, url, code);
    const { device, key } = signedIn;
    const { profile, replaced } = await saveProfile(cli, { name: as, url, device, key }).catch(async (error) => {
      // Nothing here knows the new key, so it mustn't stay good.
      const unkept: Profile = { name: as ?? "", url, device, key: { in: "file", value: key } };
      const why = await endKey(cli, unkept);
      if (why) cli.say(stillThere(unkept, why));
      throw error;
    });
    await endReplaced(replaced);
    return show(
      { profile: profile.name, url, device, key: profile.key?.in },
      `Signed in to ${url} as "${device.name}", profile ${profile.name}. The key is in ${profile.key?.in === "keychain" ? "this computer's keychain" : "a file only you can read"}.`,
    );
  },

  logout(_args, { cli, asked, show }) {
    const file = readProfiles(cli);
    const url = asked.server === undefined ? null : serverUrl(asked.server);
    const profile = asked.profile
      ? profileNamed(file, asked.profile)
      : url
        ? file.profiles.find((p) => p.url === url)
        : currentProfile(file);
    if (!profile)
      throw new CliError("This computer isn't signed in there", { exit: EXIT.unreachable, code: "NOT_SIGNED_IN" });
    return forget(cli, profile, show);
  },

  "profile list"(_args, { cli, show }) {
    const file = readProfiles(cli);
    const { profiles } = file;
    const current = currentProfile(file);
    const width = Math.max(0, ...profiles.map((p) => p.name.length));
    return show(
      { profiles: profiles.map((p) => shownProfile(p, current)) },
      profiles.length === 0
        ? `Signed in nowhere. Sign in with \`${BRAND.id} login <address>\`.`
        : profiles
            .map(
              (p) =>
                `${p === current ? "*" : " "} ${p.name.padEnd(width)}  ${p.url}${p.device ? `  as "${p.device.name}"` : ""}`,
            )
            .join("\n"),
    );
  },

  "profile use"({ name }, { cli, show }) {
    const profile = switchProfile(cli, name);
    return show(shownProfile(profile, profile), `Commands go to ${profile.url} now.`);
  },

  "profile remove": ({ name }, { cli, show }) => forget(cli, profileNamed(readProfiles(cli), name), show),

  async doctor(_args, { cli, asked, show }) {
    const checks: Check[] = [];
    const agent = askerOf(cli, asked);
    checks.push({
      name: "Who asks",
      ok: true,
      says: agent
        ? `an agent (${agent}), so an agent's rights apply`
        : `you. An agent is known by a variable such as ${AGENT_HARNESSES["claude-code"].idEnvVar} or ${T3_THREAD_ENV_VAR}`,
    });
    const target = await findTarget(cli, asked).catch((error: unknown) => {
      if (!(error instanceof CliError)) throw error;
      checks.push({ name: "Server", ok: false, says: error.message });
      return null;
    });
    if (target) {
      const from = target.profile
        ? `, from profile ${target.profile.name}`
        : target.via === "runner"
          ? ", this computer's runner"
          : "";
      checks.push({ name: "Server", ok: true, says: `${target.url}${from}` });
      let fix: string | undefined =
        "Check the address, and that this computer is online. A Cortex at home may need Tailscale.";
      const health = await healthOf(cli, target.url).then(
        (found) => found ?? `that isn't ${BRAND.name}`,
        (error: unknown) => {
          if (error instanceof BeingUpdatedError) fix = undefined;
          return whyOf(error);
        },
      );
      checks.push(
        typeof health === "string"
          ? {
              name: "Reached",
              ok: false,
              says: health,
              ...(fix ? { fix } : {}),
            }
          : health.version === BRAND.version
            ? { name: "Reached", ok: true, says: `v${health.version}, as this command line` }
            : {
                name: "Reached",
                ok: true,
                says: `v${health.version}. This command line is v${BRAND.version}, so a few commands may differ`,
              },
      );
      if (typeof health !== "string") {
        checks.push(
          await createClient(cli, target)
            .run({ command: "whoami", args: {} })
            .then(
              ({ result }): Check => {
                const me = result?.data as { name?: string; agent?: boolean } | undefined;
                return {
                  name: "Signed in",
                  ok: true,
                  says: `as "${me?.name}", with ${me?.agent ? "an agent's" : "your"} rights`,
                };
              },
              (error: unknown): Check => ({
                name: "Signed in",
                ok: false,
                says: error instanceof Error ? error.message : String(error),
              }),
            ),
        );
      }
    }
    const runner = await healthOf(cli, cli.localRunner, 1_500).catch(() => null);
    checks.push({
      name: "Runner here",
      ok: true,
      says:
        runner?.role === "runner"
          ? `v${runner.version}. Agents on this computer go through it`
          : "none. Agents on this computer use its key",
    });
    const width = Math.max(...checks.map((c) => c.name.length));
    show(
      { ok: checks.every((c) => c.ok), checks },
      checks
        .map(
          (c) =>
            `${c.ok ? "ok" : "--"}  ${c.name.padEnd(width)}  ${c.says}${c.fix ? `\n    ${" ".repeat(width)}  ${c.fix}` : ""}`,
        )
        .join("\n"),
    );
    return checks.every((c) => c.ok) ? EXIT.done : EXIT.failed;
  },

  async open({ task }, { cli, globals, asked, show }) {
    const target = await findTarget(cli, asked);
    const client = createClient(cli, target);
    const { board } = globals;
    const read = async (command: string, args: Record<string, unknown>, forBoard?: string) =>
      (await client.run({ command, args, ...(forBoard ? { board: forBoard } : {}) })).result?.data as Record<
        string,
        unknown
      >;
    let url: string;
    if (task) url = String((await read("tasks show", { task, logbook: 0 }, board)).url);
    else if (board) url = String((await read("boards show", { board })).url);
    else url = String((await read("whoami", {})).server);
    const opened = await cli.browse(url);
    return show({ url, opened }, opened ? `Opened ${url}` : url);
  },

  async "requests wait"({ id, output }, { cli, globals, asked }) {
    const target = await findTarget(cli, asked);
    const client = createClient(cli, target);
    const shown = { ...globals, ...(output === undefined ? {} : { output }) };
    return follow(cli, client, target, await client.look(id), shown, claimOf(id).claim);
  },

  help({ words = [] }, { cli, show }) {
    const { text, commands, found } = help(words);
    if (!found) {
      cli.say(text);
      return EXIT.failed;
    }
    return show({ commands: commands.map(described) }, text);
  },

  completion({ shell }, { cli }) {
    cli.out(completionScript(shell));
    return EXIT.done;
  },

  async "app open"(_args, { cli, show }) {
    const app = appHere(cli);
    if (!app || !(await cli.launch(app.command, app.args))) {
      throw new CliError(`${BRAND.name}'s desktop app wasn't found on this computer`, { code: "NOT_FOUND" });
    }
    return show({ started: app.command }, `Opened ${BRAND.name}.`);
  },

  async "app status"(_args, { cli, show }) {
    const { data, text } = await appStatus(cli);
    return show(data, text);
  },

  async "app show"(args, { cli, show }) {
    const shown = await askApp(cli, "app show", args);
    return show(shown, `The app shows ${shown.board.name}.`);
  },

  async "app theme"(args, { cli, show }) {
    checkThemeArgs(args);
    const theme = await askApp(cli, "app theme", args);
    return show(theme, themeText(theme, args));
  },

  async "app look"(args, { cli, show }) {
    const look = await askApp(cli, "app look", args);
    return show(look, lookText(look, args));
  },

  async "app tray"(args, { cli, show }) {
    const tray = await askApp(cli, "app tray", args);
    const others = tray.icons.filter((icon) => icon !== tray.icon).join(" or ");
    return show(tray, `The tray icon is ${tray.icon}.${args.icon ? "" : ` It can be ${others}.`}`);
  },

  async "app release-notes"(args, { cli, show }) {
    const { on } = await askApp(cli, "app release-notes", args);
    return show({ on }, `The app ${on ? "shows" : "doesn't show"} release notes after an update.`);
  },

  async "app insiders"(args, { cli, show }) {
    const { on } = await askApp(cli, "app insiders", args);
    return show({ on }, `The app ${on ? "takes pre-releases too" : "takes normal releases only"}.`);
  },

  async "app update"(args, { cli, show }) {
    const answer = await askApp(cli, "app update", args);
    return show(answer, updateAnswer(answer, args.auto));
  },
};

async function needsNoKey(cli: Cli, url: string): Promise<boolean> {
  try {
    await createClient(cli, { url, key: null, agent: null, via: "cortex" }).run({ command: "whoami", args: {} });
    return true;
  } catch {
    return false;
  }
}
