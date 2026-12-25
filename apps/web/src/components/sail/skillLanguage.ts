import { StreamLanguage, type StreamParser } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";

// Highlighting for a SKILL.md in the script editor: its frontmatter, headings, lists, code and placeholders. Enough to
// read one by, without the Markdown parser, which the rich editor doesn't share with CodeMirror.

interface State {
  frontmatter: "before" | "in" | "after";
  fenced: boolean;
}

const parser: StreamParser<State> = {
  startState: () => ({ frontmatter: "before", fenced: false }),
  token(stream, state) {
    if (stream.sol()) {
      if (state.frontmatter !== "after" && stream.match(/^---\s*$/)) {
        state.frontmatter = state.frontmatter === "before" ? "in" : "after";
        return "comment";
      }
      if (state.frontmatter === "before") state.frontmatter = "after";
      if (state.frontmatter === "in" && stream.match(/^[\w-]+(?=:)/)) return "typeName";
      if (stream.match(/^\s*```.*$/)) {
        state.fenced = !state.fenced;
        return "comment";
      }
      if (state.fenced) {
        stream.skipToEnd();
        return "string";
      }
      if (state.frontmatter === "after") {
        if (stream.match(/^#{1,6}\s.*$/)) return "keyword";
        if (stream.match(/^\s*(?:[-*+]|\d+\.)\s/)) return "atom";
        if (stream.match(/^>\s.*$/)) return "comment";
      }
    }
    if (stream.match(/^\{\{[^}]*\}\}/)) return "typeName";
    if (state.frontmatter === "after") {
      if (stream.match(/^`[^`]+`/)) return "string";
      if (stream.match(/^\*\*[^*]+\*\*/)) return "atom";
    }
    stream.next();
    stream.eatWhile(/[^`*{]/);
    return null;
  },
};

export const skillLanguage = (): Extension => [StreamLanguage.define(parser), EditorView.lineWrapping];
