// Builds the mockup into one file that opens from disk: ../462-setup-guide.html. From the repo's root:
//   node docs/mockups/462-setup-guide/build.mjs
// It draws with the app's own components and styles (apps/web/src), so it looks as the app did when it was built.
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const web = fileURLToPath(new URL("../../../apps/web/", import.meta.url));
const require = createRequire(web + "package.json");
const load = async (name) => (await import(pathToFileURL(require.resolve(name)).href)).default;

/** Packages come from the web app, as this folder has none. */
const fromWeb = {
  name: "from-web",
  enforce: "pre",
  resolveId(source, importer, options) {
    if (!importer?.startsWith(here) || /^[./~\0]/.test(source)) return null;
    return this.resolve(source, web + "src/main.tsx", { ...options, skipSelf: true });
  },
};

/** The repo's package.json has its author's details; the page needs the app's name only. */
const nameOnly = {
  name: "name-only",
  enforce: "pre",
  transform(code, id) {
    if (!id.split("?")[0].endsWith("/package.json") || id.includes("node_modules")) return null;
    const { name, displayName, version } = JSON.parse(code);
    const at = "https://example.com/board";
    return { code: JSON.stringify({ name, displayName, version, homepage: at, repository: { url: at } }), map: null };
  },
};

/** The script and the styles go into the page itself. */
const oneFile = {
  name: "one-file",
  enforce: "post",
  generateBundle(_options, bundle) {
    const page = bundle["index.html"];
    let html = page.source;
    for (const [file, item] of Object.entries(bundle)) {
      if (file.endsWith(".css")) {
        html = html.replace(/<link rel="stylesheet"[^>]*>/, () => `<style>${item.source}</style>`);
        delete bundle[file];
      } else if (file.endsWith(".js")) {
        const code = item.code.replaceAll("</script", "<\\/script");
        html = html.replace(/<script type="module"[^>]*><\/script>/, "");
        html = html.replace("</body>", () => `<script type="module">${code}</script></body>`);
        delete bundle[file];
      }
    }
    page.source = html;
  },
};

export default async () => {
  const [react, tailwind] = [await load("@vitejs/plugin-react"), await load("@tailwindcss/vite")];
  return {
    root: here,
    configFile: false,
    publicDir: false,
    plugins: [fromWeb, nameOnly, react(), tailwind(), oneFile],
    resolve: { alias: { "~": web + "src" }, dedupe: ["react", "react-dom"] },
    build: {
      outDir: here + "dist",
      emptyOutDir: true,
      assetsInlineLimit: 1e8,
      cssCodeSplit: false,
      modulePreload: false,
      rollupOptions: { output: { codeSplitting: false } },
    },
  };
};
