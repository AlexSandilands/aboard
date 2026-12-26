// The map's look standing still, as SVG and CSS alone: for the pages that show before the web app does, or without it.
// They run no script (docs/features/cortex.md#sign-in-and-devices), and sign in the same if the picture is missing.
import { drawCore, type Rgb } from "./drawCore.ts";
import { STARS } from "./sky.ts";
import { drawnAsSvg } from "./svgPen.ts";

/** The map's light in the default theme, light and dark. A test in the web app checks it against `--glow` (index.css). */
export const CORTEX_GLOW: { light: Rgb; dark: Rgb } = { light: [69, 130, 205], dark: [49, 168, 238] };

/** Half the width and height the still needs around its middle; its glow fades out just past them. */
const HALF = { width: 160, height: 84 };

const once = (make: () => string) => {
  let made: string | null = null;
  return () => (made ??= make());
};

/** Cortex around 0,0 with a radius of 60, one moment of what the map shows, as the inside of an `<svg>`. */
export const cortexStill = once(() =>
  drawnAsSvg("cortex-", (pen, dark) =>
    drawCore(pen, "map", {
      x: 0,
      y: 0,
      r: 60,
      t: 4,
      glow: dark ? CORTEX_GLOW.dark : CORTEX_GLOW.light,
      dark,
      busy: 0,
    }),
  ),
);

/** The map's stars: each at its share of the space's width and height, so any size of it is evenly filled. `every` thins them. */
export const cortexStars = (every = 1): string => {
  const alike = new Map<string, string>();
  STARS.forEach((s, i) => {
    if (i % every) return;
    const how = `${s.tint ? ' class="tint"' : ""} opacity="${s.light.toFixed(1)}"`;
    const percent = (v: number) => `${Number(((((v % 1) + 1) % 1) * 100).toFixed(1))}%`;
    alike.set(how, `${alike.get(how) ?? ""}<circle cx="${percent(s.x)}" cy="${percent(s.y)}" r="${s.size}"/>`);
  });
  return [...alike].map(([how, stars]) => `<g${how}>${stars}</g>`).join("");
};

const sky = once(() => `<svg class="sky" aria-hidden="true">${cortexStars()}</svg>`);
/** Space behind a whole page: the first thing in its `<body>`. */
export const cortexSky = (): string => sky();

const above = once(
  () =>
    `<svg class="cortex" viewBox="${-HALF.width} ${-HALF.height} ${HALF.width * 2} ${HALF.height * 2}" fill="none" aria-hidden="true">${cortexStill()}</svg>`,
);
/** Cortex over a page's card: the first thing in its `<main>`, which leaves it room (`CORTEX_LOOK_CSS`). */
export const cortexAbove = (): string => above();

const rgb = (c: Rgb) => `rgb(${c.join(" ")})`;

/** What the two above need, after `STANDALONE_PAGE_TOKENS_CSS`: the map's space, stars and clouds. */
export const CORTEX_LOOK_CSS = `:root{--glow:light-dark(${rgb(CORTEX_GLOW.light)},${rgb(CORTEX_GLOW.dark)});--space:light-dark(color-mix(in oklab,var(--canvas) 94%,var(--glow)),color-mix(in oklab,#040509 94%,var(--glow)))}
body{background:radial-gradient(circle 42vw at 14% 82%,light-dark(rgb(150 130 240 / .1),rgb(76 58 160 / .17)),transparent),radial-gradient(circle 40vw at 88% 16%,light-dark(rgb(110 190 220 / .12),rgb(24 104 128 / .16)),transparent),var(--space);background-attachment:fixed}
.sky{position:fixed;inset:0;z-index:-1;width:100%;height:100%;pointer-events:none}
.sky g{fill:light-dark(color-mix(in srgb,var(--glow) 62%,transparent),#fff)}.sky .tint{fill:light-dark(color-mix(in srgb,var(--glow) 62%,transparent),var(--glow))}
main:has(>.cortex){position:relative;margin-top:9rem}
.cortex{position:absolute;z-index:-1;left:50%;bottom:calc(100% + .25rem);width:16rem;height:8.4rem;translate:-50%;overflow:visible;pointer-events:none}
@media (max-height:36rem){main:has(>.cortex){margin-top:6rem}.cortex{width:10rem;height:5.25rem}}
.brand{display:flex;align-items:center;gap:.6rem;margin:0 0 1.25rem;font-weight:650;letter-spacing:-.01em}
.brand span{display:flex}.brand svg{width:1.75rem;height:1.75rem;flex:none;border-radius:.4rem;box-shadow:0 0 0 1px var(--border),0 1px 2px rgb(0 0 0 / .15)}`;
