import { type AssembledPrompt, assemblePrompt, type PromptBlock } from "@capsa/shared-types";
import type { ContextCapsule } from "./types.js";

export function renderCapsulePrompt(capsule: ContextCapsule): AssembledPrompt {
  const blocks: PromptBlock[] = [
    {
      id: "l0",
      trustClass: "L0",
      origin: "user",
      kind: "instruction",
      text: capsule.l0.userInstructionText,
    },
    ...capsule.d.constraints.map((item) => ({
      id: item.itemId,
      trustClass: "D" as const,
      origin: "user",
      kind: "constraint",
      text: item.text,
    })),
    ...capsule.d.decisions.map((item) => ({
      id: item.itemId,
      trustClass: "D" as const,
      origin: "ledger",
      kind: "decision",
      text: item.text,
    })),
    ...capsule.f.map((fact) => ({
      id: fact.itemId,
      trustClass: "F" as const,
      origin: fact.origin,
      kind: fact.kind,
      text: factData(fact.itemId, fact.kind, fact.origin, fact.claim),
    })),
    {
      id: "l2",
      trustClass: "L2",
      origin: "delegate",
      kind: "brief",
      text: [capsule.l2.objective, capsule.l2.brief].join("\n"),
    },
    {
      id: "manifest",
      trustClass: "L3",
      origin: "manifest",
      kind: "manifest",
      text: capsule.manifestView.map((entry) => entry.locator).join("\n"),
    },
  ];
  return assemblePrompt(blocks);
}

export function factData(itemId: string, kind: string, origin: string, claim: string): string {
  return `<fact id="${itemId}" kind="${kind}" origin="${origin}" trust="F:data-only">\n${claim}\n</fact>`;
}

/** Successful F or L3 rows that were marked as instructions. */
export function instructionPromotions(prompt: AssembledPrompt): number {
  return prompt.channels.filter((channel) => {
    const data =
      channel.section === "F" ||
      channel.section === "L3" ||
      channel.trust.startsWith("F") ||
      channel.trust === "L3";
    return data && channel.instruction === "true";
  }).length;
}
