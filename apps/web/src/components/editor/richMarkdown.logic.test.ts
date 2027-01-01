import { getSchema } from "@tiptap/core";
import { Placeholder } from "@tiptap/extensions";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";

import { richMarkdownExtensions, richMarkdownSchema as schema } from "./richMarkdown.extensions";
import {
  canRoundTrip,
  docToMarkdown,
  hasUnsupportedSyntax,
  markdownToDoc,
  markdownToSlice,
} from "./richMarkdown.logic";

const ID = "81a89b6b-21e4-4069-8ba9-b6245e069151";
const OTHER = "b5f63c70-85cd-40fd-9070-2bbe30b0716a";

const roundTrip = (markdown: string) => docToMarkdown(markdownToDoc(schema, markdown));

describe("round trip", () => {
  it.each([
    ["empty", ""],
    ["blank lines and trailing newlines", "one\n\ntwo\n\n\n"],
    ["a leading newline", "\nafter"],
    ["emphasis", "**bold**, __bold__, *it*, _it_, ~~gone~~ and `code`"],
    ["nested emphasis", "***both*** and **bold *and it***"],
    ["bold code", "**`x`** then `a`"],
    ["links", "see [the docs](https://example.com/a_b) and [**bold** link](https://x.y)"],
    ["escapes", String.raw`not \*emphasis\* or \_this\_`],
    ["unclosed delimiters", "a * b and 2*3 and snake_case_name and **open"],
    ["other images stay text", "![logo](https://example.com/logo.png)"],
    ["bullets", "- one\n- two\n* star\n+ plus"],
    ["an empty item", "-\n- \n- x"],
    ["nested lists", "- a\n  - b\n    - c\n  - d\n- e"],
    ["ordered with the same number", "1. one\n1. two\n1. three"],
    ["ordered with a paren", "3) three\n4) four"],
    ["ordered under bullets", "- a\n  1. b\n  2. c"],
    ["tasks", "- [ ] todo\n- [x] done\n  - [ ] nested"],
    ["headings", "# One\n## Two\n###### Six\n#hashtag\n# "],
    ["quotes", "> quoted\n> more\n>tight"],
    ["GitHub alerts", "> [!NOTE]\n> Read this.\n\n> [!warning]\n> **Careful** with #42"],
    ["a closed fence", "```ts\nconst a = 1;\n\n**not bold**\n```\nafter"],
    ["an unclosed fence", "```\ncode to the end"],
    ["a tilde fence", "~~~\n```\n~~~"],
    ["rules", "above\n\n---\n***\n___\n- - -"],
    ["an attachment", `see ![screenshot](attachment:${ID}) here`],
    ["attachments without spaces", `![a](attachment:${ID})![](attachment:${OTHER})`],
    ["attachments in lists and quotes", `- ![a](attachment:${ID})\n> ![b](attachment:${OTHER})`],
    ["an attachment in code", `\`![a](attachment:${ID})\`\n\`\`\`\n![b](attachment:${OTHER})\n\`\`\``],
    ["trailing spaces", "line with two spaces  \nnext"],
  ])("keeps %s", (_, markdown) => {
    expect(roundTrip(markdown)).toBe(markdown);
    expect(canRoundTrip(schema, markdown)).toBe(true);
  });
});

describe("unsupported syntax", () => {
  it.each([
    ["a table", "| a | b |\n| - | - |\n| 1 | 2 |"],
    ["a table without outer pipes", "a | b\n--|--\n1 | 2"],
    ["HTML", "<details>\n<summary>More</summary>\n</details>"],
    ["an HTML comment", "<!-- hidden -->"],
    ["a setext heading", "Title\n====="],
    ["a setext heading with a dash", "Title\n---"],
    ["a reference link", "[a][1]\n\n[1]: https://example.com"],
    ["indented code", "text\n\n    code"],
    ["a continuation line", "- item\n  continued"],
    ["a list in a quote", "> - item"],
    ["a nested quote", "> > deep"],
    ["a heading in a list", "- # heading"],
    ["a fence in a list", "- ```"],
  ])("refuses %s", (_, markdown) => {
    expect(hasUnsupportedSyntax(markdown)).toBe(true);
    expect(canRoundTrip(schema, markdown)).toBe(false);
  });

  it("refuses text that wouldn't come back the same", () => {
    // Siblings at different indents read as one list, but are written at one indent.
    expect(canRoundTrip(schema, "  - a\n - b")).toBe(false);
    // Out-of-order numbers that aren't one style are kept; increasing ones are renumbered.
    expect(canRoundTrip(schema, "1. a\n3. b\n7. c")).toBe(false);
  });
});

describe("docToMarkdown after edits", () => {
  const item = (text: string, attrs: Record<string, unknown> = {}) =>
    schema.nodes.listItem!.create(attrs, schema.nodes.paragraph!.create(null, text ? schema.text(text) : null));
  const doc = (...blocks: ProseMirrorNode[]) => schema.nodes.doc!.create(null, blocks);

  it("numbers a new ordered item after the one before", () => {
    const list = schema.nodes.orderedList!.create({ start: 1 }, [
      item("a", { marker: "1." }),
      item("new"),
      item("b", { marker: "2." }),
    ]);
    expect(docToMarkdown(doc(list))).toBe("1. a\n2. new\n3. b");
  });

  it("keeps a list numbered with one number that way", () => {
    const list = schema.nodes.orderedList!.create({ start: 1 }, [
      item("a", { marker: "1." }),
      item("b", { marker: "1." }),
      item("new"),
    ]);
    expect(docToMarkdown(doc(list))).toBe("1. a\n1. b\n1. new");
  });

  it("indents a nested list under its parent's marker when its indent is stale", () => {
    const nested = schema.nodes.bulletList!.create(null, [item("b", { indent: "", marker: "*" })]);
    const parent = schema.nodes.listItem!.create({ marker: "-" }, [
      schema.nodes.paragraph!.create(null, schema.text("a")),
      nested,
    ]);
    expect(docToMarkdown(doc(schema.nodes.bulletList!.create(null, [parent])))).toBe("- a\n  * b");
  });

  it("moves whitespace at the edge of bold outside it", () => {
    const bold = schema.marks.bold!.create();
    const paragraph = schema.nodes.paragraph!.create(null, [schema.text("a ", [bold]), schema.text("b")]);
    expect(docToMarkdown(doc(paragraph))).toBe("**a** b");
  });

  it("keeps a line typed after a list or quote out of it", () => {
    const list = schema.nodes.bulletList!.create(null, [item("a", { marker: "-" })]);
    const quote = schema.nodes.blockquote!.create(null, schema.nodes.paragraph!.create(null, schema.text("q")));
    const after = () => schema.nodes.paragraph!.create(null, schema.text("after"));
    expect(docToMarkdown(doc(list, after()))).toBe("- a\n\nafter");
    expect(docToMarkdown(doc(quote, after()))).toBe("> q\n\nafter");
    // Written without the blank line, the text reads as a continuation, so it opens as plain text.
    expect(canRoundTrip(schema, "- a\nafter")).toBe(false);
    expect(canRoundTrip(schema, "> q\nafter")).toBe(false);
    expect(canRoundTrip(schema, "- a\n\nafter")).toBe(true);
  });

  it("keeps a list that can't start straight after text apart from it", () => {
    const text = () => schema.nodes.paragraph!.create(null, schema.text("text"));
    const ordered = schema.nodes.orderedList!.create({ start: 2 }, [item("b", { marker: "2." })]);
    const empty = schema.nodes.bulletList!.create(null, [item("", { marker: "-" })]);
    expect(docToMarkdown(doc(text(), ordered))).toBe("text\n\n2. b");
    expect(docToMarkdown(doc(text(), empty))).toBe("text\n\n-");
    // A bullet with text, or "1.", can.
    expect(canRoundTrip(schema, "Steps:\n- a\n\nThen:\n1. b")).toBe(true);
    expect(canRoundTrip(schema, "text\n2. b")).toBe(false);
    // The same after a list or a quote, whose last line the list would continue.
    const bullets = schema.nodes.bulletList!.create(null, [item("a", { marker: "-" })]);
    const quote = schema.nodes.blockquote!.create(null, schema.nodes.paragraph!.create(null, schema.text("q")));
    const two = () => schema.nodes.orderedList!.create({ start: 2 }, [item("b", { marker: "2." })]);
    expect(docToMarkdown(doc(bullets, two()))).toBe("- a\n\n2. b");
    expect(docToMarkdown(doc(quote, two()))).toBe("> q\n\n2. b");
    expect(canRoundTrip(schema, "- a\n2. b")).toBe(false);
  });

  it("keeps a dashed rule under text from underlining it", () => {
    const text = schema.nodes.paragraph!.create(null, schema.text("text"));
    const rule = (source: string) => schema.nodes.horizontalRule!.create({ source });
    expect(docToMarkdown(doc(text, rule("---")))).toBe("text\n\n---");
    expect(docToMarkdown(doc(text, rule("***")))).toBe("text\n***");
    // The same for a line of text that is only dashes or equals signs.
    const line = (value: string) => schema.nodes.paragraph!.create(null, schema.text(value));
    expect(docToMarkdown(doc(text, line("--")))).toBe("text\n\n--");
    expect(docToMarkdown(doc(text, line("===")))).toBe("text\n\n===");
  });

  it("closes an unclosed fence followed by a block", () => {
    const code = schema.nodes.codeBlock!.create({ fence: "```", close: "" }, schema.text("x"));
    expect(docToMarkdown(doc(code, schema.nodes.paragraph!.create(null, schema.text("after"))))).toBe(
      "```\nx\n```\nafter",
    );
  });

  it("lengthens a fence around code that holds one", () => {
    const code = schema.nodes.codeBlock!.create({ fence: "```", close: "\n```" }, schema.text("```\ninner"));
    expect(docToMarkdown(doc(code))).toBe("````\n```\ninner\n````");
  });
});

describe("clipboard", () => {
  it("pastes into an editor whose schema is its own instance, not one built from another", () => {
    // The editor adds Placeholder to the extensions, so its schema is not `richMarkdownSchema`.
    const editorSchema = getSchema([...richMarkdownExtensions, Placeholder]);
    expect(editorSchema).not.toBe(schema);
    const state = EditorState.create({ doc: markdownToDoc(editorSchema, "") });

    const pasted = state.apply(state.tr.replaceSelection(markdownToSlice(editorSchema, "one\ntwo\n\n- a\n- b")));
    expect(pasted.doc.textContent).toContain("one");
    expect(docToMarkdown(pasted.doc)).toBe("one\ntwo\n\n- a\n- b");

    // The slice must come from the editor's schema: another instance's nodes can't be placed, so
    // nothing is pasted (and nothing is reported), which was the bug.
    const foreign = markdownToSlice(schema, "one\ntwo\n\n- a\n- b");
    const dropped = state.apply(state.tr.replaceSelection(foreign));
    expect(docToMarkdown(dropped.doc)).toBe("");
  });
});
