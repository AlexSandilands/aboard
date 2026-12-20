import type { StoreApi } from "zustand";
import { afterEach } from "vitest";
import { useThemeEditorStore } from "~/components/settings/theme/themeEditorStore";
import { useConnection } from "~/state/connection";
import { useMachineFocus } from "~/state/fleet";
import * as ui from "~/state/ui";

// Vitest setup: the files in a worker share their modules (`isolate: false` in vite.config.ts), so a store one test
// file changed would be the next file's starting state: connection.test.ts left the board offline, and the device tests
// after it failed. Every shared store goes back to how it was made after each test. A new store goes here.
type Store = Pick<StoreApi<object>, "setState"> & { getInitialState: () => object };
const isStore = (value: unknown): value is Store =>
  typeof value === "function" && "getInitialState" in value && "setState" in value;

const stores: Store[] = [
  useConnection,
  useMachineFocus,
  useThemeEditorStore,
  ...Object.values(ui as Record<string, unknown>).filter(isStore),
];

afterEach(() => {
  for (const store of stores) store.setState(store.getInitialState(), true);
});
