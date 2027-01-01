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
    ["lists that can start straight after text", "Steps:\n- a\n\nThen:\n1. b"],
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
    // Read as a continuation of the line above, so written back with a blank line between.
    expect(canRoundTrip(schema, "- a\nafter")).toBe(false);
    expect(canRoundTrip(schema, "> q\nafter")).toBe(false);
    expect(canRoundTrip(schema, "text\n2. b")).toBe(false);
    expect(canRoundTrip(schema, "- a\n2. b")).toBe(false);
  });
});

describe("a document edited in the editor", () => {
  const { nodes, marks } = schema;
  const text = (value: string) => nodes.paragraph!.create(null, value ? schema.text(value) : null);
  const item = (value: string, attrs: Record<string, unknown> = {}, ...nested: ProseMirrorNode[]) =>
    nodes.listItem!.create(attrs, [text(value), ...nested]);
  const bullets = (...items: ProseMirrorNode[]) => nodes.bulletList!.create(null, items);
  const ordered = (start: number, ...items: ProseMirrorNode[]) => nodes.orderedList!.create({ start }, items);
  const quote = nodes.blockquote!.create(null, text("q"));
  const rule = (source: string) => nodes.horizontalRule!.create({ source });
  const code = (value: string, close: string) => nodes.codeBlock!.create({ fence: "```", close }, schema.text(value));
  const a = bullets(item("a", { marker: "-" }));
  const two = ordered(2, item("b", { marker: "2." }));

  /** What a reader sees as blocks: each one's kind and words, without the blank lines between them. */
  const blocks = (doc: ProseMirrorNode) =>
    doc.children
      .filter((node) => node.type !== nodes.paragraph || node.textContent !== "")
      .map((node) => {
        const inside: string[] = [];
        node.descendants((child) => {
          if (child.isTextblock) inside.push(child.textContent);
        });
        return [node.type.name, ...(node.isTextblock ? [node.textContent] : inside)];
      });

  it.each<[string, ProseMirrorNode[], string]>([
    [
      "an item added to a numbered list",
      [ordered(1, item("a", { marker: "1." }), item("new"), item("b", { marker: "2." }))],
      "1. a\n2. new\n3. b",
    ],
    [
      "an item added to a list numbered with one number",
      [ordered(1, item("a", { marker: "1." }), item("b", { marker: "1." }), item("new"))],
      "1. a\n1. b\n1. new",
    ],
    [
      "a nested list whose indent is stale",
      [bullets(item("a", { marker: "-" }, bullets(item("b", { indent: "", marker: "*" }))))],
      "- a\n  * b",
    ],
    [
      "bold that ends in a space",
      [nodes.paragraph!.create(null, [schema.text("a ", [marks.bold!.create()]), schema.text("b")])],
      "**a** b",
    ],
    ["a line typed after a list", [a, text("after")], "- a\n\nafter"],
    ["a line typed after a quote", [quote, text("after")], "> q\n\nafter"],
    ["a list from 2 after text", [text("text"), two], "text\n\n2. b"],
    ["a list from 2 after a list", [a, two], "- a\n\n2. b"],
    ["a list from 2 after a quote", [quote, two], "> q\n\n2. b"],
    ["an empty item after text", [text("text"), bullets(item("", { marker: "-" }))], "text\n\n-"],
    ["a dashed rule under text", [text("text"), rule("---")], "text\n\n---"],
    ["a starred rule under text", [text("text"), rule("***")], "text\n***"],
    ["a line of dashes under text", [text("text"), text("--")], "text\n\n--"],
    ["a line of equals signs under text", [text("text"), text("===")], "text\n\n==="],
    ["a block after an unclosed fence", [code("x", ""), text("after")], "```\nx\n```\nafter"],
    ["code that holds a fence", [code("```\ninner", "\n```")], "````\n```\ninner\n````"],
  ])("reads back as the same blocks: %s", (_, content, markdown) => {
    const doc = nodes.doc!.create(null, content);
    const written = docToMarkdown(doc);
    expect(written).toBe(markdown);
    expect(blocks(markdownToDoc(schema, written))).toEqual(blocks(doc));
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
