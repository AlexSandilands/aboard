import { escapeHtml } from "@repo/contracts";
import { cortexStars, cortexStill } from "@repo/contracts/cortex-look";

// The first run's one picture (docs/features/desktop.md#where-the-server-runs): the server as the Cortex map draws it,
// this computer, and what is between them. CSS alone moves it to the place that is pointed at, focused or chosen, as the
// page runs no script. Hidden from screen readers: each card's text says the same.

/** Lucide's 24px outlines (ISC licence). */
const ICONS = {
  laptop:
    '<path d="M18 5a2 2 0 0 1 2 2v8.526a2 2 0 0 0 .212.897l1.068 2.127a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45l1.068-2.127A2 2 0 0 0 4 15.526V7a2 2 0 0 1 2-2z"/><path d="M20.054 15.987H3.946"/>',
  folder:
    '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  server:
    '<rect width="20" height="8" x="2" y="2" rx="2" ry="2"/><rect width="20" height="8" x="2" y="14" rx="2" ry="2"/><line x1="6" x2="6.01" y1="6" y2="6"/><line x1="6" x2="6.01" y1="18" y2="18"/>',
} as const;

const icon = (name: keyof typeof ICONS, x: number, y: number) =>
  `<g class="icon" transform="translate(${x} ${y})">${ICONS[name]}</g>`;

/** A name and a line under it, at one end of the picture. `shows` is the class that says when. */
const words = (shows: string, x: number, y: number, name: string, role: string) =>
  `<g class="${shows}"><text x="${x}" y="${y}" class="name">${escapeHtml(name)}</text><text x="${x}" y="${y + 17}">${escapeHtml(role)}</text></g>`;

/** Where each place puts what moves, as the CSS variables the picture's parts read. */
function scene({
  server,
  box,
  line,
  shown,
}: {
  /** The server's middle, and its size as a share of the still's. */
  server: readonly [x: number, y: number, size: number];
  /** The top of This computer's box, which ends at the same height each time. */
  box: number;
  /** From This computer to the server. Curves all, so that one turns into another. */
  line: string;
  shown: "here" | "cloud" | "elsewhere";
}): string {
  const [x, y, size] = server;
  const shows = (["here", "cloud", "elsewhere"] as const).map((at) => `--${at}:${at === shown ? 1 : 0}`).join(";");
  return `--server:translate(${x}px,${y}px) scale(${size});--box:${box}px;--box-height:${BOX_END - box}px;--line:path("${line}");--socket:${line.split(/[ C]/)[1]}px;${shows}`;
}
const BOX_END = 368;

const scenes = (oldBoard: boolean) =>
  [
    [
      "this-computer",
      scene({
        server: oldBoard ? [120, 204, 0.62] : [120, 160, 0.64],
        box: oldBoard ? 118 : 12,
        line: oldBoard ? "M120 306C120 280 120 240 120 204" : "M120 306C120 270 120 220 120 160",
        shown: "here",
      }),
    ],
    ["cloud", scene({ server: [120, 146, 0.5], box: 290, line: "M120 290C120 250 120 200 120 146", shown: "cloud" })],
    [
      "elsewhere",
      scene({ server: [172, 118, 0.38], box: 290, line: "M120 290C120 205 172 215 172 118", shown: "elsewhere" }),
    ],
  ] as const;

/** The picture, for the `<figure>` beside the choices. */
export function firstRunPicture(oldBoard: boolean): string {
  const old = oldBoard
    ? `<g class="here old"><path class="line" d="M120 68V204"/><rect class="box" x="20" y="12" width="200" height="56" rx="14"/>${icon("folder", 36, 28)}${words("ticked", 74, 36, "Your old boards", "Read, never changed")}${words("unticked", 74, 36, "Your old boards", "Left as it is")}</g>`
    : "";
  return (
    `<svg class="stars">${cortexStars(4)}</svg>` +
    `<svg class="picture" viewBox="0 0 240 380" fill="none">` +
    `<g class="cloud"><path class="puff" d="M60 196a36 36 0 0 1-4-71.5 60 60 0 0 1 112-12 42 42 0 0 1 14 83.5z"/></g>` +
    `<rect class="box main" x="20" y="12" width="200" height="356" rx="14"/>${old}` +
    `<path class="line join" d="M120 306C120 270 120 220 120 160"/><circle class="light" r="2.6"/>` +
    `<g class="server">${cortexStill()}<g class="icon" transform="translate(-19 -19) scale(1.6)">${ICONS.server}</g></g>` +
    `<circle class="socket" cx="120" cy="306" r="3"/>` +
    words("cloud middle", 120, 28, "Your cloud server", "Keeps the boards") +
    words("elsewhere middle", 120, 28, "A server elsewhere", "On another machine") +
    icon("laptop", 38, 317) +
    words("here", 76, 326, "This computer", "Runs the server") +
    words("cloud", 76, 326, "This computer", "Runs tasks for it") +
    words("elsewhere", 76, 326, "This computer", "Runs tasks for it") +
    `</svg>`
  );
}

/**
 * The picture's CSS. The place pointed at wins over the one focused, and that over the one chosen: the rules are as
 * specific as each other, so the last that fits counts.
 */
export const firstRunPictureCss = (oldBoard: boolean): string => `
.illustration{position:relative;margin:0;min-height:22rem;border-radius:.75rem;overflow:hidden;background:var(--space);border:1px solid var(--border)}
.illustration svg{position:absolute;inset:0;width:100%;height:100%}
.stars g{fill:light-dark(color-mix(in srgb,var(--glow) 62%,transparent),#fff)}.stars .tint{fill:light-dark(color-mix(in srgb,var(--glow) 62%,transparent),var(--glow))}
${(["#place-{}:checked", "#choice-{}:focus-within", "#choice-{}:hover"] as const)
  .flatMap((state) =>
    scenes(oldBoard).map(([place, vars]) => `main:has(${state.replace("{}", place)}) .picture{${vars}}`),
  )
  .join("\n")}
.picture .here{opacity:var(--here)}.picture .cloud{opacity:var(--cloud)}.picture .elsewhere{opacity:var(--elsewhere)}
.picture .server{transform:var(--server)}
.picture .box{fill:color-mix(in srgb,var(--surface) 72%,transparent);stroke:var(--input)}
.picture .box.main{y:var(--box);height:var(--box-height);stroke:var(--glow);stroke-width:1.25}
.picture .line{stroke:var(--glow);stroke-width:1.5;stroke-linecap:round}
.picture .join{d:var(--line)}
.picture .socket{cy:var(--socket);fill:var(--glow)}
.picture .light{fill:light-dark(var(--glow),#fff);offset-path:var(--line);opacity:0}
.picture .puff{fill:color-mix(in srgb,var(--glow) 9%,transparent);stroke:color-mix(in srgb,var(--glow) 70%,transparent);stroke-width:1.25;stroke-linejoin:round}
.picture .icon{stroke:var(--text-muted);stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.picture .server .icon{stroke:#fff}
.picture text{font:12px system-ui,sans-serif;fill:var(--text-muted)}
.picture .name{font-weight:600;font-size:13px;fill:var(--text)}
.picture .middle text{text-anchor:middle}
main:has(#bring:checked) .unticked,main:not(:has(#bring:checked)) .ticked{display:none}
main:not(:has(#bring:checked)) .old :is(.line,.box){stroke-dasharray:3 5;stroke:var(--text-muted);opacity:.6}
@media (prefers-reduced-motion:no-preference){
.picture :is(.here,.cloud,.elsewhere){transition:opacity .3s}
.picture :is(.server,.box.main,.join,.socket){transition:transform .5s,y .5s,height .5s,d .5s,cy .5s;transition-timing-function:cubic-bezier(.3,.7,.2,1)}
.picture .light{animation:along 3.6s ease-in-out infinite}
}
@keyframes along{0%{offset-distance:0%;opacity:0}15%,60%{opacity:1}80%,to{offset-distance:78%;opacity:0}}`;
