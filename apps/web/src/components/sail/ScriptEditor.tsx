import { lazy, Suspense, useImperativeHandle, useRef, type ReactNode, type Ref } from "react";
import { Textarea } from "~/components/ui/textarea";
import { insertIntoTextarea, type Inserter } from "./InsertChips";
import type { ScriptEditorLanguage } from "./ScriptEditorImpl";
import { isWriting } from "./scripts.logic";

// CodeMirror is a few hundred kB, so it loads with the first script field, not with the board.
const ScriptEditorImpl = lazy(() => import("./ScriptEditorImpl"));

/**
 * A code editor for a script, or for plain text: monospace, line numbers and highlighting for its language. Until the editor has loaded
 * (and if it never does) the same value is editable in a plain text area. `inserter` is set to what puts text at the
 * cursor; `header` and `footer` sit inside its frame, above and below the code.
 */
export function ScriptEditor({
  language,
  value,
  onChange,
  label,
  placeholder,
  inserter,
  header,
  footer,
  readOnly = false,
}: {
  /** "text" for prose, such as instructions to an agent; "markdown" for a skill's text. */
  language: ScriptEditorLanguage;
  value: string;
  onChange: (value: string) => void;
  /** The accessible name. */
  label: string;
  placeholder?: string;
  inserter?: Ref<Inserter>;
  header?: ReactNode;
  footer?: ReactNode;
  /** To read and copy from, not to change. */
  readOnly?: boolean;
}) {
  const fallbackBox = useRef<HTMLTextAreaElement>(null);
  // Set by the editor once it has loaded; until then inserts go to the text area.
  const loaded = useRef<Inserter | null>(null);
  useImperativeHandle(
    inserter,
    () => ({
      insert: (text) =>
        loaded.current ? loaded.current.insert(text) : insertIntoTextarea(fallbackBox.current, text, onChange),
    }),
    [onChange],
  );

  return (
    // --script-editor-bg is opaque on purpose: the editor's sticky line-number gutter paints it, so code scrolled
    // sideways passes behind the numbers instead of showing through. Dark mode lays the input tint over the opaque
    // background as a gradient layer, because mixing the two colours would keep the tint's own transparency (the
    // default dark theme's input colour and the Contrast setting are both translucent).
    <div className="relative overflow-hidden rounded-lg border border-input shadow-xs/5 ring-ring/24 transition-shadow [--script-editor-bg:var(--background)] [background:var(--script-editor-bg)] has-[.cm-focused,textarea:focus-visible]:border-ring has-[.cm-focused,textarea:focus-visible]:ring-[3px] dark:[--script-editor-bg:linear-gradient(var(--script-editor-tint),var(--script-editor-tint)),var(--background)] dark:[--script-editor-tint:color-mix(in_srgb,var(--color-input)_32%,transparent)]">
      {header ? <div className="border-b border-input/70 px-2 py-1.5">{header}</div> : null}
      <Suspense
        fallback={
          <Textarea
            ref={fallbackBox}
            aria-label={label}
            className="font-mono text-xs"
            spellCheck={isWriting(language)}
            rows={10}
            unstyled
            readOnly={readOnly}
            value={value}
            placeholder={placeholder}
            onChange={(event) => onChange(event.currentTarget.value)}
          />
        }
      >
        <ScriptEditorImpl
          language={language}
          value={value}
          onChange={onChange}
          label={label}
          placeholder={placeholder}
          inserter={loaded}
          readOnly={readOnly}
        />
      </Suspense>
      {footer ? <div className="border-t border-input/70 px-2.5 py-1">{footer}</div> : null}
    </div>
  );
}
