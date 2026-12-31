import type { EditablePrompt, Suggestion } from "@repo/contracts";
import { action } from "../types.ts";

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

export const suggestionActions = [
  action("suggestions list", {
    run: (_args, { services }) => ({ prompts: services.suggestions.editable() }),
    text: ({ prompts }) =>
      prompts.length === 0
        ? "Nothing on this board is editable by suggestion yet."
        : `Editable prompts (${prompts.length}):\n${prompts.map(promptLine).join("\n")}`,
  }),

  action("suggestions show", {
    run: ({ target }, { services }) => {
      const prompt = services.suggestions.read(target);
      return { prompt, earlier: services.suggestions.forTarget(prompt.key) };
    },
    text: ({ prompt, earlier }) =>
      [
        `${prompt.title}  (target: ${prompt.key})`,
        `hash: ${prompt.hash}`,
        `used by: ${prompt.usedBy.join(", ")}`,
        earlier.length > 0
          ? `earlier suggestions (newest first):\n${earlier.map(earlierLine).join("\n")}`
          : "earlier suggestions: none",
        "",
        "----- current text -----",
        prompt.text,
      ].join("\n"),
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
          ? "Accept or reject it on the board, in Settings → Skills. Nothing has changed yet."
          : "The user reviews it under Settings > Skills > Suggested changes and accepts or rejects it; nothing has changed yet.",
      ]
        .filter(Boolean)
        .join("\n"),
  }),
];
