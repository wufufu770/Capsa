import { CAPSA_PRODUCT } from "@capsa/shared-types";

export const AGENT_CORE = {
  packageId: "@capsa/agent-core",
  phase: "phase1",
  product: CAPSA_PRODUCT.name,
  staticToolSurface: true,
} as const;

export { applyMainCompaction } from "./compaction.js";
export type {
  LoopEvent,
  ProjectGuidanceInput,
  RunRequest,
  RuntimePaths,
  UntrustedContext,
} from "./runtime.js";
export { resumeTask, runTask, statusTask, undoTask } from "./runtime.js";
export type { SkillBody, SkillCatalog, SkillIndexEntry } from "./skills.js";
export {
  indexUserSkills,
  loadUserSkill,
  SkillTrustError,
  skillIndexPrompt,
  skillPrefixHash,
} from "./skills.js";
export { pinSnapshot, snapshotManifest, storeRedactedSnapshot } from "./snapshot.js";
export type { WorkspaceIo } from "./tools.js";
export { createBuiltinTools, workspaceIo } from "./tools.js";
