import { useState, type ComponentProps } from "react";
import { syncBlurInputDraft } from "./blurInput.logic";
import { Input } from "~/components/ui/input";

/** A text setting saved on blur or Enter, like a CLI path. When `onSave` returns false, it shows the saved value again. */
export function BlurInput({
  value,
  onSave,
  ...props
}: Omit<ComponentProps<typeof Input>, "value" | "onChange" | "onBlur"> & {
  value: string;
  onSave: (next: string) => void | false;
}) {
  const [draft, setDraft] = useState(value);
  const [seenValue, setSeenValue] = useState(value);
  if (value !== seenValue) {
    setSeenValue(value);
    setDraft(syncBlurInputDraft(draft, seenValue, value));
  }
  return (
    <Input
      {...props}
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        if (draft !== value && onSave(draft) === false) setDraft(value);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          event.currentTarget.blur();
        }
      }}
    />
  );
}
