import { useEffect, useRef, useState, type ComponentProps } from "react";
import { failedBlurInputDraft, syncBlurInputDraft } from "./blurInput.logic";
import { Input } from "~/components/ui/input";
import { useHoldsDraft } from "~/lib/drafts";

/**
 * A text setting saved on blur or Enter, like a CLI path. When `onSave` returns false, or a promise that fails, it shows
 * the saved value again. A write that changes `value` at once and takes it back when it fails (useUpdateSettings) needs
 * no promise. Whatever made the promise also says why it failed.
 */
export function BlurInput({
  value,
  onSave,
  ...props
}: Omit<ComponentProps<typeof Input>, "value" | "onChange" | "onBlur"> & {
  value: string;
  onSave: (next: string) => void | false | Promise<unknown>;
}) {
  const [draft, setDraft] = useState(value);
  const [seenValue, setSeenValue] = useState(value);
  if (value !== seenValue) {
    setSeenValue(value);
    setDraft(syncBlurInputDraft(draft, seenValue, value));
  }
  useHoldsDraft(draft !== value);
  // For a save that fails later: the value may have changed since.
  const latest = useRef(value);
  useEffect(() => {
    latest.current = value;
  }, [value]);
  const save = () => {
    if (draft === value) return;
    const saved = onSave(draft);
    if (saved === false) setDraft(value);
    else if (saved) saved.catch(() => setDraft((now) => failedBlurInputDraft(now, draft, latest.current)));
  };
  return (
    <Input
      {...props}
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={save}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          event.currentTarget.blur();
        }
      }}
    />
  );
}
