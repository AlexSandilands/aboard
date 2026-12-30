import { vi } from "vitest";
// Loaded here, before any test file's fake `window`: it decides once, as it loads, whether it runs in a browser, and
// keeps unused queries for 5 minutes there and for good elsewhere. It is a package, so `vi.resetModules()` doesn't load
// it again: the first file to import it would decide for the whole worker. A package that does the same goes here too.
import "@tanstack/react-query";

// Vitest setup: the files in a worker share their modules (`isolate: false` in vite.config.ts), and vitest forgets only
// the mocked modules themselves between files: those that imported them would keep the mock. A module loaded while a file
// had a fake `window` or `localStorage` keeps what it read there as well. So a file that mocked a module or stubbed a
// global leaves no module behind. This is done where vitest clears its mocks, since a file whose tests are all skipped
// runs no `afterAll`. The mocker isn't in vitest's types: afterFile.test.ts fails if an upgrade moves it.
interface Mocker {
  registries: Map<string, { keys(): Iterable<string> }>;
  reset(): void;
  resetsModules?: boolean;
}
const { __vitest_mocker__: mocker } = globalThis as typeof globalThis & { __vitest_mocker__: Mocker };
// Once per worker: this file runs again for each test file.
if (!mocker.resetsModules) {
  mocker.resetsModules = true;
  let stubbed = false;
  const stubGlobal = vi.stubGlobal.bind(vi);
  vi.stubGlobal = (name, value) => {
    stubbed = true;
    return stubGlobal(name, value);
  };
  const reset = mocker.reset.bind(mocker);
  mocker.reset = () => {
    // Every file that imports gets a registry, so only an entry in one says it mocked something.
    const mocked = [...mocker.registries.values()].some((registry) => [...registry.keys()].length > 0);
    if (mocked || stubbed) vi.resetModules();
    stubbed = false;
    reset();
  };
}
