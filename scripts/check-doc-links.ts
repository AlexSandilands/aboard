/**
 * Fails when docs point at files or headings that don't exist: relative links in Markdown files (with their `#anchor`,
 * same-page anchors too), and `docs/….md` paths mentioned anywhere in the repo (source comments, skills, AGENTS.md),
 * with their `#anchor`. A bare `name.md#anchor` in code passes when any Markdown file of that name has the anchor.
 * Anchors are GitHub's heading slugs plus explicit `<a id>`s. External URLs aren't checked. Run with `pnpm docs:check`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

// Templates hold placeholder links such as `NNNN-title.md`. A shipped migration is never edited, so the doc a comment in
// one names may since have moved.
const skipped = (file: string) =>
  file.startsWith("docs/templates/") || file.startsWith("apps/server/src/db/migrations/");
const textFile = /\.(md|ts|tsx|js|mjs|css|html|json|ya?ml|sql)$/;
// A `docs/` path that isn't the tail of a URL or of a longer path, with its anchor if it has one.
const docsPath = /(?<![\w./-])(docs\/[\w./-]+\.md)\b(?:#([\w%-]+))?/g;
// Any other `….md#anchor` in code, such as `fleet.md#held-tasks` or `../guide/sail.md#fix-prs`.
const bareAnchor = /(?<![\w./-])((?:\.{1,2}\/)?(?:[\w-]+\/)*[\w.-]+\.md)#([\w%-]+)/g;
const mdLink = /\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const refLink = /^\s*\[[^\]]+\]:\s*<?(\S+?)>?(?:\s|$)/gm;

/** Blanks out fenced blocks and code spans, keeping line breaks so line numbers still match. */
function withoutCode(markdown: string): string {
  return (
    withoutFences(markdown)
      // Code spans of any length, so a ``span with ` in it`` goes too.
      .replace(/(`+)[^`\n]*?\1/g, (span) => " ".repeat(span.length))
  );
}

function withoutFences(markdown: string): string {
  // A fence may be indented (inside a list item); it closes on a fence of the same kind at least as long, or at the
  // end of the file.
  return markdown.replace(/^ *(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ *\1[`~]*[ \t]*$|(?![\s\S]))/gm, (block) =>
    block.replace(/[^\n]/g, " "),
  );
}

/**
 * GitHub's slug of a heading's text: the rendered text lowercased, every character but letters, digits, marks, `_`,
 * `-` and spaces dropped, spaces turned into `-`. Markup goes first: code ticks, link targets, emphasis, HTML tags.
 */
export function slugOf(heading: string): string {
  const text = heading
    .replace(/<[^>]*>/g, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`/g, "")
    .replace(/(\*{1,3}|(?<![\w])_{1,3})([^*_]+?)\1(?![\w])/g, "$2");
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
}

/** Every anchor a Markdown file has: its headings' slugs, numbered `-1`, `-2`… when they repeat, and `<a id>`s. */
export function anchorsOf(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  const text = withoutFences(markdown);
  for (const match of text.matchAll(/^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/gm)) {
    const slug = slugOf(match[1]!);
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    anchors.add(count === 0 ? slug : `${slug}-${count}`);
  }
  for (const match of text.matchAll(/<a\s+(?:[^>]*\s)?(?:id|name)=["']([^"']+)["']/g)) anchors.add(match[1]!);
  return anchors;
}

/** The anchor most like `wanted`, to suggest with a broken one. */
export function closest(wanted: string, anchors: Iterable<string>): string | undefined {
  let best: string | undefined;
  let bestDistance = Infinity;
  for (const anchor of anchors) {
    const distance = editDistance(wanted, anchor);
    if (distance < bestDistance) [best, bestDistance] = [anchor, distance];
  }
  return best;
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length]!;
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split("\n").length;
}

function decoded(fragment: string): string | undefined {
  try {
    return decodeURIComponent(fragment);
  } catch {
    return undefined;
  }
}

function check(): string[] {
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\n")
    .filter((file) => textFile.test(file) && !skipped(file) && existsSync(join(root, file)));

  const anchorCache = new Map<string, Set<string>>();
  const anchorsAt = (absolute: string) => {
    let anchors = anchorCache.get(absolute);
    if (!anchors) anchorCache.set(absolute, (anchors = anchorsOf(readFileSync(absolute, "utf8"))));
    return anchors;
  };
  const byName = new Map<string, string[]>();
  for (const file of files) {
    if (!file.endsWith(".md")) continue;
    const name = basename(file);
    byName.set(name, [...(byName.get(name) ?? []), join(root, file)]);
  }

  const broken: string[] = [];
  /** Adds `where  target (no #anchor; closest #x)` when none of `candidates` has the anchor. */
  const checkAnchor = (where: string, target: string, fragment: string, candidates: string[]) => {
    const anchor = decoded(fragment);
    if (anchor === undefined) return broken.push(`${where}  ${target} (bad %-escape)`);
    if (candidates.some((file) => anchorsAt(file).has(anchor))) return;
    const near = closest(
      anchor,
      candidates.flatMap((file) => [...anchorsAt(file)]),
    );
    broken.push(`${where}  ${target} (no #${anchor}${near ? `; closest #${near}` : ""})`);
  };

  for (const file of files) {
    const text = readFileSync(join(root, file), "utf8");
    const isMarkdown = file.endsWith(".md");

    const named = new Set<number>();
    for (const match of text.matchAll(docsPath)) {
      named.add(match.index);
      const where = `${file}:${lineOf(text, match.index)}`;
      const path = join(root, match[1]!);
      if (!existsSync(path)) broken.push(`${where}  ${match[1]}`);
      else if (match[2]) checkAnchor(where, match[0], match[2], [path]);
    }
    if (!isMarkdown) {
      for (const match of text.matchAll(bareAnchor)) {
        if (named.has(match.index) || match[1]!.startsWith("docs/")) continue;
        // Not a path this repo can resolve from a comment, so take any file of that name.
        const candidates = byName.get(basename(match[1]!)) ?? [];
        if (candidates.length === 0) continue;
        checkAnchor(`${file}:${lineOf(text, match.index)}`, match[0], match[2]!, candidates);
      }
      continue;
    }

    const prose = withoutCode(text);
    for (const match of [...prose.matchAll(mdLink), ...prose.matchAll(refLink)]) {
      const target = match[1]!;
      // Skip URLs with a scheme (https:, mailto:, t3code:).
      if (/^[a-z][\w+.-]*:/i.test(target)) continue;
      const where = `${file}:${lineOf(prose, match.index)}`;
      const [pathPart, fragment] = target.split("#", 2) as [string, string | undefined];
      let path: string;
      try {
        path = decodeURIComponent(pathPart.replace(/\?.*$/, ""));
      } catch {
        broken.push(`${where}  ${target} (bad %-escape)`);
        continue;
      }
      const resolved =
        path === "" ? join(root, file) : path.startsWith("/") ? join(root, path) : join(root, dirname(file), path);
      if (!existsSync(resolved)) {
        broken.push(`${where}  ${posix.normalize(target)}`);
        continue;
      }
      if (fragment && resolved.endsWith(".md") && statSync(resolved).isFile()) {
        checkAnchor(where, target, fragment, [resolved]);
      }
    }
  }
  return broken;
}

if (import.meta.main) {
  const broken = check();
  if (broken.length > 0) {
    console.error(`Broken doc links (${broken.length}):\n${broken.map((line) => `  ${line}`).join("\n")}`);
    process.exit(1);
  }
  console.log("Doc links and anchors OK.");
}
