import type { EditablePrompt, Suggestion, SuggestionView } from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { ago, lines, toType } from "../text.ts";
import { action, type CommandOn } from "../types.ts";

// Suggested changes to prompts and skills (docs/features/suggestions.md). Agents propose; only the owner applies.

/** One line per target: its key, what it is and where it is used. */
const promptLine = (p: EditablePrompt): string => {
  const note = p.builtin ? " (built-in: accepting saves it as the user's own skill)" : "";
  return `- ${p.key}  ${p.title}${note}\n  used by: ${p.usedBy.join(", ")}`;
};

/** One line per earlier suggestion: when, what became of it, and the first line of its rationale. */
const earlierLine = (s: Suggestion): string => {
  const day = (s.resolvedAt ?? s.createdAt).slice(0, 10);
  const why = s.rationale.split("\n")[0]!.trim();
  return `- ${day} ${s.status}: ${why.length > 160 ? `${why.slice(0, 159)}…` : why}`;
};

const openOnes = ({ services }: CommandOn): SuggestionView[] =>
  services.suggestions.list().items.filter((s) => s.status === "open");

/** The open suggestion somebody named: by its id, the start of it, or what it changes. */
function openNamed(on: CommandOn, named: string): SuggestionView {
  const open = openOnes(on);
  const wanted = named.toLowerCase();
  const found = open.filter(
    (s) =>
      s.id.toLowerCase().startsWith(wanted) ||
      s.targetKey.toLowerCase() === wanted ||
      s.targetKey.toLowerCase() === `skill:${wanted}`,
  );
  if (found.length === 1) return found[0]!;
  if (found.length > 1) {
    throw new AppError("CONFLICT", `${found.length} suggestions start with ${named}. Give more of its id`);
  }
  throw new AppError("NOT_FOUND", `No open suggestion is called ${named}. \`suggestions list\` has them`);
}

/** The owner's decision, whoever typed it: an agent's only runs on their yes. */
const OWNER = "user";

export const suggestionActions = [
  action("suggestions list", {
    run: (_args, on) => ({
      prompts: on.services.suggestions.editable(),
      open: openOnes(on).map(({ baseText: _base, proposed: _proposed, ...suggestion }) => suggestion),
    }),
    text: ({ prompts, open }, on) => {
      const editable =
        prompts.length === 0
          ? "Nothing on this board is editable by suggestion yet."
          : `Editable prompts (${prompts.length}):\n${prompts.map(promptLine).join("\n")}`;
      // An agent with the tools suggests, and doesn't decide.
      if (on.over === "mcp" || open.length === 0) return editable;
      return lines(
        `Suggested changes (${open.length}):`,
        ...open.map((s) =>
          lines(
            `- ${s.id.slice(0, 8)}  ${s.title}, by ${s.actor} ${ago(s.createdAt)}${s.current === "same" ? "" : " (its text has changed since, so it can't be accepted)"}`,
            `  ${s.rationale.split("\n")[0]}`,
          ),
        ),
        `${toType(on, "suggestions show <target>")} has the whole of one.`,
        "",
        editable,
      );
    },
  }),

  action("suggestions show", {
    run: ({ target }, { services }) => {
      const prompt = services.suggestions.read(target);
      return { prompt, earlier: services.suggestions.forTarget(prompt.key) };
    },
    text: ({ prompt, earlier }, { over }) => {
      const open = over === "cli" ? earlier.find((s) => s.status === "open") : undefined;
      return [
        `${prompt.title}  (target: ${prompt.key})`,
        `hash: ${prompt.hash}`,
        `used by: ${prompt.usedBy.join(", ")}`,
        earlier.length > 0
          ? `earlier suggestions (newest first):\n${earlier.map(earlierLine).join("\n")}`
          : "earlier suggestions: none",
        "",
        "----- current text -----",
        prompt.text,
        ...(open
          ? ["", `----- suggested by ${open.actor} (${open.id.slice(0, 8)}) -----`, open.rationale, "", open.proposed]
          : []),
      ].join("\n");
    },
  }),

  action("suggestions write", {
    run: ({ target, baseHash, proposed, rationale, evidence = [], actor: who }, { services, actor }) => {
      const { suggestion, replaced } = services.suggestions.suggest(
        { target, baseHash, proposed, rationale, evidence },
        actor(who),
      );
      return { suggestion, replaced: replaced?.id ?? null };
    },
    text: ({ suggestion, replaced }, { over }) =>
      [
        `Suggested a change to ${suggestion.title} (suggestion ${suggestion.id}).`,
        replaced ? `It replaces the open suggestion ${replaced} for the same target.` : null,
        over === "cli"
          ? `\`suggestions accept ${suggestion.id.slice(0, 8)}\` asks the owner for their yes, and it is on the board in Settings → Skills. Nothing has changed yet.`
          : "The user reviews it under Settings > Skills > Suggested changes and accepts or rejects it; nothing has changed yet.",
      ]
        .filter(Boolean)
        .join("\n"),
  }),

  action("suggestions accept", {
    prepare: (args, on) => {
      const { id, current, title } = openNamed(on, args.suggestion);
      if (current !== "same") {
        throw new AppError("CONFLICT", `${title} has changed since that was suggested, so it can't be accepted`);
      }
      return { suggestion: id };
    },
    ask: ({ suggestion }, { services }) => {
      const { title, actor: by, rationale, evidence, baseText, proposed } = services.suggestions.get(suggestion);
      return {
        title: `Accept the change to ${title}?`,
        body: rationale,
        facts: [
          { label: "Suggested by", value: by },
          ...(evidence.length > 0 ? [{ label: "What shows it", value: evidence.join(" · ") }] : []),
        ],
        texts: [{ label: title, before: baseText, after: proposed }],
        yes: "Accept change",
      };
    },
    run: ({ suggestion }, { services }) => {
      const done = services.suggestions.accept(suggestion, OWNER);
      if (done.status !== "accepted") {
        throw new AppError("CONFLICT", done.outcome ?? "The text changed since it was suggested, so it wasn't applied");
      }
      const { baseText: _base, proposed: _proposed, ...accepted } = done;
      return accepted;
    },
    text: ({ title, outcome }) => lines(`Accepted the change to ${title}.`, outcome),
  }),

  action("suggestions reject", {
    prepare: (args, on) => ({ suggestion: openNamed(on, args.suggestion).id }),
    ask: ({ suggestion }, { services }) => {
      const { title, actor: by, rationale } = services.suggestions.get(suggestion);
      return {
        title: `Reject the change to ${title}?`,
        body: rationale,
        facts: [{ label: "Suggested by", value: by }],
        yes: "Reject change",
      };
    },
    run: ({ suggestion }, { services }) => {
      const { baseText: _base, proposed: _proposed, ...rejected } = services.suggestions.reject(suggestion, OWNER);
      return rejected;
    },
    text: ({ title }) => `Rejected the change to ${title}.`,
  }),
];
