/**
 * This repository's own lint rules, loaded by .oxlintrc.json. A rule goes here when a mistake can be seen in the code
 * itself: then the editor, the commit hook and CI all point at the line, and no test has to read the sources.
 */

interface Node {
  type: string;
  start: number;
  end: number;
  value?: unknown;
  quasis?: { value: { raw: string } }[];
  callee?: Node;
  object?: Node;
  property?: Node;
  name?: string;
  parent?: Node;
}
interface Context {
  filename: string;
  sourceCode: { getText: (node: Node) => string };
  report: (problem: { node: Node; message: string }) => void;
}

const fileIs = (context: Context, names: string[]) =>
  names.some((name) => context.filename.replaceAll("\\", "/").endsWith(`/${name}`));

// A fixed opacity takes quiet text under 4.5:1 in the light themes and lets the page through a card. The utilities in
// apps/web/src/index.css fade in dark only, and keep the whole colour in light.
const FADED: { found: RegExp; use: string; except?: string[] }[] = [
  {
    found: /(?<![\w-])(?:text-(?:sidebar-)?muted-foreground|text-secondary-label|bg-card)\/\d+/,
    use: "a faint-* utility",
  },
  {
    // Unless the same list sets the whole colour for light.
    found:
      /(?<!dark:\S*)text-(?:error|warning|success|info|destructive|important)(?:-foreground)?\/\d+(?![^"]* light:\S*text-)/,
    use: "a light: colour beside it, or fade it with dark: only",
  },
  {
    found: /(?<![\w:-])bg-muted-foreground\/\d+(?![\d]| light:(?:bg-muted-foreground\/42|border ))/,
    use: "a bg-mark-faint-* utility",
    except: ["PanelAnimationsPreview.tsx", "skeleton.tsx"],
  },
  { found: /tabular-nums opacity-\d+/, use: "a dim-* utility" },
];
/** Names of what puts a whole element back: fading it takes its text along. */
const SET_BACK = /(?:archivedAt|inactive|heldBack|blocked|dimmed)$/;
/** Icons without a word in them. */
const WORDLESS = ["SplitCard.tsx", "SidebarRailContent.tsx", "TaskSectionNav.tsx"];

interface Conditional extends Node {
  test?: Node;
  left?: Node;
}

const fadedClasses = {
  create(context: Context) {
    const check = (node: Node, text: string) => {
      for (const { found, use, except } of FADED) {
        const match = found.exec(text);
        if (match && !(except && fileIs(context, except)) && !(use.includes("dim-") && fileIs(context, WORDLESS))) {
          context.report({ node, message: `"${match[0]}" is too faint in the light themes: use ${use} (index.css).` });
        }
      }
      const parent: Conditional | undefined = node.parent;
      const condition = parent?.type === "LogicalExpression" ? parent.left : parent?.test;
      if (!condition || condition === node || fileIs(context, WORDLESS)) return;
      const faded = /(?<![\w:-])opacity-\d+/.exec(text);
      if (faded && SET_BACK.test(context.sourceCode.getText(condition))) {
        context.report({ node, message: `"${faded[0]}" fades the text with it: use a dim-* utility (index.css).` });
      }
    };
    return {
      Literal(node: Node) {
        if (typeof node.value === "string") check(node, node.value);
      },
      TemplateLiteral(node: Node) {
        check(node, node.quasis!.map(({ value }) => value.raw).join(" "));
      },
    };
  },
};

const SHAPE_RULE =
  "Name its entry in REQUEST_SHAPES (packages/contracts/src/requestShapes.ts), adding one for a new shape, so that the " +
  "proof test runs it on every offered provider (ADR 0022)";

/** Every request the board makes of a provider names its shape, so that a new one can't skip the proof. */
const requestShape = {
  create(context: Context) {
    return {
      CallExpression(node: Node) {
        const callee = node.callee!;
        const method = callee.type === "MemberExpression" ? callee.property?.name : callee.name;
        // `runner.start` and `this.deps.runner.start` alike.
        const of =
          callee.type === "MemberExpression" ? (callee.object!.property?.name ?? callee.object!.name) : undefined;
        const text = context.sourceCode.getText(node);
        const needs =
          method === "start" && of === "runner" && /^[^(]*\(\s*\{/.test(text)
            ? { has: /\bshape\b/.test(text), what: "starts a run without a request shape" }
            : method === "resolveOperationModel"
              ? { has: text.includes("requestNeeds("), what: "doesn't pass requestNeeds(<shape>)" }
              : method === "runStructured" || (method === "run" && (of === "executor" || of === "exec"))
                ? { has: text.includes("requestLockdown("), what: "doesn't take requestLockdown(<shape>)" }
                : null;
        if (needs && !needs.has) context.report({ node, message: `This ${needs.what}. ${SHAPE_RULE}.` });
      },
    };
  },
};

export default {
  meta: { name: "repo" },
  rules: { "faded-classes": fadedClasses, "request-shape": requestShape },
};
