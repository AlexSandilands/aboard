import type { ModelTierSetting } from "@repo/contracts";
import { expect, it } from "vitest";
import { createHandoffEdits, newHandoff, saveHandoffEdit } from "./customHandoffs.logic";
import { createProfileEdits, saveProfileEdit } from "./modelProfiles.logic";
import { createTierEdits, saveTierChange } from "./modelTiers.logic";

/*
 * The server replaces a whole tier, and the whole list of custom models or hand-offs. So two quick edits, both made
 * to what the page last read, must not each leave out the other.
 */

/** Each setting with an A and a B: `save` edits one of them in `cached`, and says what it sent. */
const SETTINGS: Record<string, () => (name: "A" | "B", cached: string[], reply: Promise<void>) => Sent> = {
  "a model tier's description and model": () => {
    const edits = createTierEdits();
    return (name, cached, reply) =>
      sending((sent) => {
        const tier: ModelTierSetting = {
          description: cached.includes("A") ? "A" : null,
          t3: null,
          cli: { codex: cached.includes("B") ? "B" : null },
        };
        const change =
          name === "A"
            ? ({ field: "description", value: "A" } as const)
            : ({ field: "cli", harness: "codex", value: "B" } as const);
        const send = ({ modelTiers: { light } }: { modelTiers: { light?: ModelTierSetting } }) => {
          sent.push(...[light!.description, light!.cli?.codex].filter((v) => typeof v === "string"));
          return reply;
        };
        return saveTierChange(edits, send, tier, "light", change);
      });
  },
  "custom models": () => {
    const edits = createProfileEdits();
    return (name, cached, reply) =>
      sending((sent) => {
        const list = cached.map((id) => ({ id, name: id, labels: [], description: null, t3: null }));
        const send = ({ modelProfiles }: { modelProfiles: Array<{ name: string }> }) => {
          sent.push(...modelProfiles.map((p) => p.name));
          return reply;
        };
        return saveProfileEdit(edits, send, list, { kind: "add", name });
      });
  },
  "custom hand-offs": () => {
    const edits = createHandoffEdits();
    return (name, cached, reply) =>
      sending((sent) => {
        const send = ({ customHandoffs }: { customHandoffs: Array<{ id: string }> }) => {
          sent.push(...customHandoffs.map((h) => h.id));
          return reply;
        };
        return saveHandoffEdit(edits, send, cached.map(newHandoff), { kind: "add", id: name });
      });
  },
};

interface Sent {
  sent: string[];
  done: Promise<void>;
}
function sending(save: (sent: string[]) => Promise<void>): Sent {
  const sent: string[] = [];
  return { sent, done: save(sent) };
}

it.each(Object.entries(SETTINGS))("an edit of %s made while another is saving keeps that one", async (_, setting) => {
  const save = setting();
  let refuse!: () => void;
  const refused = new Promise<void>((_resolve, reject) => (refuse = () => reject(new Error("refused"))));
  const first = save("A", [], refused);
  const second = save("B", [], Promise.resolve());
  expect(first.sent).toEqual(["A"]);
  expect(second.sent).toEqual(["A", "B"]);
  refuse();
  await Promise.all([first.done, second.done]);
  // With both answered, one that was refused included, the next is made to what the server has.
  expect(save("B", [], Promise.resolve()).sent).toEqual(["B"]);
});
