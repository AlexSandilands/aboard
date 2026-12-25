/** Outside updates replace even an unsaved edit; unchanged props preserve typing. */
export function syncBlurInputDraft(draft: string, seenValue: string, value: string): string {
  return value !== seenValue ? value : draft;
}

/** After a save failed: the saved value again, unless something else was typed meanwhile. */
export function failedBlurInputDraft(draft: string, sent: string, value: string): string {
  return draft === sent ? value : draft;
}
