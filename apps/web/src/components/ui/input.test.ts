import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Input } from "./input";

describe.each([false, true])("Input (nativeInput: %s)", (nativeInput) => {
  const html = (spellCheck?: boolean) => renderToStaticMarkup(createElement(Input, { nativeInput, spellCheck }));

  it("is spell-checked only where the field asks for it", () => {
    expect(html()).toContain('spellCheck="false"');
    expect(html(true)).toContain('spellCheck="true"');
  });
});
