export interface Loadable<Script> {
  /** The script, once a load has succeeded. */
  readonly script: Script | null;
  /** Loads it unless it is there. It never rejects: after a failure `script` is still null, and calling it tries again. */
  load: () => Promise<void> | undefined;
}

/** A script loaded when first needed, whose failed load (offline, or its file replaced by an update) isn't for good. */
export function loadable<Script>(load: () => Promise<Script>): Loadable<Script> {
  let script: Script | null = null;
  let loading: Promise<void> | undefined;
  return {
    get script() {
      return script;
    },
    load: () => {
      if (script) return undefined;
      loading ??= load()
        .then(
          (loaded) => void (script = loaded),
          () => {},
        )
        .finally(() => (loading = undefined));
      return loading;
    },
  };
}
