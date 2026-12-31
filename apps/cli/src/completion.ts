import { BRAND, COMMANDS, NONE } from "@repo/contracts";
import { argsOf, commandsUnder, findCommand, GLOBAL_FLAGS } from "./args.ts";
import type { Cli } from "./cli.ts";
import { readProfiles } from "./profiles.ts";

// Completing commands in a shell. The script only passes the words on: the command line itself knows what may follow, so a
// script made once stays right after an update.

/** The hidden command the scripts call, with the words before the cursor and then the one being typed. */
export const COMPLETE = "__complete";
/** Its answer where the name of a file is wanted. */
const FILES = ":files";

type Offer = readonly [word: string, about: string];

export function complete(cli: Cli, words: readonly string[]): string {
  const before = words.slice(0, -1);
  const typing = words.at(-1) ?? "";
  const offers = offersFor(cli, before, typing);
  return offers === "files"
    ? FILES
    : offers
        .filter(([word]) => word.startsWith(typing))
        .map(([word, about]) => (about ? `${word}\t${about}` : word))
        .join("\n");
}

function offersFor(cli: Cli, before: readonly string[], typing: string): readonly Offer[] | "files" {
  const plain = before.filter((w) => !w.startsWith("-"));
  const found = findCommand(plain);
  const args = found ? argsOf(found.command) : [];
  const last = before.at(-1) ?? "";
  const named = (flag: string, short: string | null) =>
    last === `--${flag}` || (short !== null && last === `-${short}`);
  const own = args.find((a) => (a.type !== "switch" || a.nullable) && named(a.flag, a.short));
  if (own?.type === "switch" && !typing.startsWith("-")) return [[NONE, ""]];
  if (own && own.type !== "switch")
    return own.files || own.upload || own.saveTo || own.textOf !== null
      ? "files"
      : (own.choices ?? []).map((choice) => [choice, ""]);
  const shared = GLOBAL_FLAGS.find((g) => g.value !== null && named(g.flag, g.short));
  if (shared) return shared.flag === "profile" ? profiles(cli) : [];
  if (typing.startsWith("-")) {
    return [
      ...args.map((a): Offer => [`--${a.flag}`, a.about]),
      ...GLOBAL_FLAGS.map((g): Offer => [`--${g.flag}`, g.about]),
    ];
  }
  if (found && found.command.name !== "help") {
    const { command, length } = found;
    const place = command.positionals?.[plain.length - length];
    if (command.name.startsWith("profile ")) return profiles(cli);
    return (args.find((a) => a.key === place)?.choices ?? []).map((choice) => [choice, ""]);
  }
  const typed = found ? plain.slice(found.length) : plain;
  if (typed.length > 0) return nextWords(typed);
  const nouns = new Map<string, string>();
  for (const { name, summary, cli: offered } of COMMANDS) {
    const [first, second] = name.split(" ");
    if (offered && !nouns.has(first!)) nouns.set(first!, second ? "" : summary);
  }
  return [...nouns].map(([word, summary]) => [
    word,
    summary ||
      nextWords([word])
        .map(([next]) => next)
        .join(", "),
  ]);
}

/** The words that may follow these in a command's name, each once. */
function nextWords(typed: readonly string[]): Offer[] {
  const next = new Map<string, string>();
  for (const { name, summary } of commandsUnder(typed)) {
    const words = name.split(" ").slice(typed.length);
    if (!next.has(words[0]!)) next.set(words[0]!, words.length > 1 ? `${words[0]}…` : summary);
  }
  return [...next];
}

function profiles(cli: Cli): Offer[] {
  try {
    return readProfiles(cli).profiles.map((p) => [p.name, p.url]);
  } catch {
    return [];
  }
}

/** A shell's name for the function: the product's id may have a dash. */
const FN = `_${BRAND.id.replaceAll(/\W/g, "_")}_complete`;

const SCRIPTS = {
  bash: `${FN}() {
  local out
  out="$(${BRAND.id} ${COMPLETE} "\${COMP_WORDS[@]:1:COMP_CWORD}" 2>/dev/null)"
  if [ "$out" = "${FILES}" ]; then
    COMPREPLY=($(compgen -f -- "\${COMP_WORDS[COMP_CWORD]}"))
  else
    local IFS=$'\\n'
    COMPREPLY=($(printf '%s\\n' "$out" | cut -f1))
  fi
}
complete -o filenames -o nosort -F ${FN} ${BRAND.id}`,
  zsh: `#compdef ${BRAND.id}
${FN}() {
  local out line
  local -a offers
  out="$(${BRAND.id} ${COMPLETE} "\${(@)words[2,CURRENT]}" 2>/dev/null)"
  if [[ "$out" == "${FILES}" ]]; then
    _files
    return
  fi
  for line in "\${(@f)out}"; do
    [[ -n "$line" ]] && offers+=("\${line/$'\\t'/:}")
  done
  _describe '${BRAND.id}' offers
}
compdef ${FN} ${BRAND.id}`,
  fish: `function ${FN}
  set -l before (commandline -opc)
  set -l typing (commandline -ct)
  set -l out (${BRAND.id} ${COMPLETE} $before[2..] "$typing" 2>/dev/null)
  if test "$out" = "${FILES}"
    __fish_complete_path "$typing"
  else
    printf '%s\\n' $out
  end
end
complete -c ${BRAND.id} -f -a "(${FN})"`,
} as const;
export type Shell = keyof typeof SCRIPTS;

/** The script, with how to load it always, as a comment. */
export function completionScript(shell: Shell): string {
  const load = {
    bash: `add to ~/.bashrc: source <(${BRAND.id} completion bash)`,
    zsh: `add to ~/.zshrc, after compinit: source <(${BRAND.id} completion zsh)`,
    fish: `${BRAND.id} completion fish > ~/.config/fish/completions/${BRAND.id}.fish`,
  }[shell];
  const script = SCRIPTS[shell];
  // zsh reads `#compdef` only on the first line, for when the script is put among its functions.
  return shell === "zsh"
    ? script.replace("\n", `\n# To have this always, ${load}\n`)
    : `# To have this always, ${load}\n${script}`;
}
