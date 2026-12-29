import type { ContextMenuParams, MenuItemConstructorOptions } from "electron";

/** What Chromium says was clicked: the parts of its `context-menu` event the menu depends on. */
export type Clicked = Pick<
  ContextMenuParams,
  "misspelledWord" | "dictionarySuggestions" | "isEditable" | "selectionText" | "linkURL"
> & {
  editFlags: Pick<ContextMenuParams["editFlags"], "canUndo" | "canRedo" | "canCut" | "canCopy" | "canPaste"> &
    Pick<ContextMenuParams["editFlags"], "canSelectAll">;
};

export interface ContextMenuActions {
  replaceMisspelling: (suggestion: string) => void;
  addToDictionary: (word: string) => void;
  copyLink: (url: string) => void;
}

const MAX_SUGGESTIONS = 5;
/** Links worth having on the clipboard; the board has no others, but agents' text is shown on it. */
const COPIED_PROTOCOLS = new Set(["http:", "https:", "mailto:", "t3code:"]);

function copiesLink(url: string, appOrigin: string): boolean {
  if (!URL.canParse(url)) return false;
  const { protocol, origin } = new URL(url);
  return COPIED_PROTOCOLS.has(protocol) && origin !== appOrigin;
}

/**
 * The right-click menu for what was clicked, empty when there is nothing to offer. `appOrigin` is the origin of the
 * buttons on the app's own pages, which are links that never load.
 */
export function contextMenuItems(
  clicked: Clicked,
  actions: ContextMenuActions,
  appOrigin: string,
): MenuItemConstructorOptions[] {
  const { misspelledWord, dictionarySuggestions, isEditable, editFlags, linkURL } = clicked;
  const groups: MenuItemConstructorOptions[][] = [];
  if (isEditable && misspelledWord) {
    const suggestions = dictionarySuggestions.slice(0, MAX_SUGGESTIONS);
    groups.push(
      suggestions.length > 0
        ? // `&` marks a shortcut letter in a native menu; doubled, it is itself.
          suggestions.map((suggestion) => ({
            label: suggestion.replaceAll("&", "&&"),
            click: () => actions.replaceMisspelling(suggestion),
          }))
        : [{ label: "No suggestions", enabled: false }],
      [{ label: "Add to dictionary", click: () => actions.addToDictionary(misspelledWord) }],
    );
  }
  if (copiesLink(linkURL, appOrigin)) groups.push([{ label: "Copy link", click: () => actions.copyLink(linkURL) }]);
  if (isEditable) {
    groups.push(
      [
        { role: "undo", label: "Undo", enabled: editFlags.canUndo },
        { role: "redo", label: "Redo", enabled: editFlags.canRedo },
      ],
      [
        { role: "cut", label: "Cut", enabled: editFlags.canCut },
        { role: "copy", label: "Copy", enabled: editFlags.canCopy },
        { role: "paste", label: "Paste", enabled: editFlags.canPaste },
      ],
      [{ role: "selectAll", label: "Select all", enabled: editFlags.canSelectAll }],
    );
  } else if (clicked.selectionText.trim()) {
    groups.push([{ role: "copy", label: "Copy", enabled: editFlags.canCopy }]);
  }
  return groups.flatMap((group, i) => (i === 0 ? group : [{ type: "separator" as const }, ...group]));
}
