import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

import { attachmentSrc } from "~/lib/api";

/**
 * The task the images shown below belong to: the machine holding it (null when the board has it) and a revision that
 * goes up each time its detail is read again. An image attached on the machine reaches the board a little later, and
 * the task's change event that follows makes a failed image load again.
 */
export interface AttachmentSource {
  machineName: string | null;
  revision: number;
}

const NO_SOURCE: AttachmentSource = { machineName: null, revision: 0 };
const AttachmentSourceContext = createContext<AttachmentSource>(NO_SOURCE);

export function AttachmentSourceProvider({ value, children }: { value: AttachmentSource; children: ReactNode }) {
  return <AttachmentSourceContext.Provider value={value}>{children}</AttachmentSourceContext.Provider>;
}

export const useAttachmentSource = (): AttachmentSource => useContext(AttachmentSourceContext);

/**
 * Whether the image fails to load. Asked again each time the task changes, and it stays missing until a load works,
 * so nothing flickers meanwhile. The browser keeps a loaded image, so asking again costs nothing.
 */
export function useImageMissing(id: string): boolean {
  const { revision } = useAttachmentSource();
  const [missing, setMissing] = useState<{ id: string; missing: boolean }>({ id, missing: false });
  useEffect(() => {
    const probe = new Image();
    const controller = new AbortController();
    probe.addEventListener("load", () => setMissing({ id, missing: false }), { signal: controller.signal });
    probe.addEventListener("error", () => setMissing({ id, missing: true }), { signal: controller.signal });
    probe.src = attachmentSrc(id);
    return () => controller.abort();
  }, [id, revision]);
  return missing.id === id && missing.missing;
}
