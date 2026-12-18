import { redactPreservingLines } from "@capsa/gateway";
import {
  type EvidencePin,
  fileLines,
  type ManifestEntry,
  manifestEntry,
  manifestHandle,
  pinFromLines,
  type TaintLevel,
  type TrustClass,
} from "@capsa/shared-types";
import { type CasStore, insertArtifact, type StateStore } from "@capsa/state-store";

export async function storeRedactedSnapshot(
  store: StateStore,
  cas: CasStore,
  input: {
    taskId: string;
    path: string;
    text: string;
    commitRef?: string;
    trustClass?: TrustClass;
    taintLevel?: TaintLevel;
    taintSources?: readonly string[];
    kind?: string;
    now?: string;
  },
): Promise<{
  artifactId: string;
  sha256: string;
  redactedText: string;
  redactedLines: readonly number[];
  byteSize: number;
}> {
  const redacted = redactPreservingLines(input.text);
  const bytes = Buffer.from(redacted.text);
  const stored = cas.put(bytes);
  const now = input.now ?? new Date().toISOString();
  const artifactId = await store.immediate((db) =>
    insertArtifact(db, {
      taskId: input.taskId,
      kind: input.kind ?? "file_snapshot",
      sha256: stored.sha256,
      byteSize: stored.byteSize,
      trustClass: input.trustClass ?? "L3",
      taintLevel: input.taintLevel ?? "none",
      taintSources: input.taintSources ?? [],
      redactedLines: redacted.redactedLines,
      origin: input.path,
      now,
    }),
  );
  return {
    artifactId,
    sha256: stored.sha256,
    redactedText: redacted.text,
    redactedLines: redacted.redactedLines,
    byteSize: stored.byteSize,
  };
}

export function pinSnapshot(input: {
  artifactId: string;
  path: string;
  redactedText: string;
  startLine: number;
  endLine: number;
  commitRef?: string;
}): EvidencePin {
  return pinFromLines({
    snapshotId: input.artifactId,
    path: input.path,
    lines: fileLines(input.redactedText),
    startLine: input.startLine,
    endLine: input.endLine,
    ...(input.commitRef === undefined ? {} : { commitRef: input.commitRef }),
  });
}

export function snapshotManifest(input: {
  artifactId: string;
  path: string;
  sha256: string;
  byteSize: number;
  trustClass?: TrustClass;
  taintLevel?: TaintLevel;
}): { entry: ManifestEntry; handle: string } {
  const entry = manifestEntry({
    artifactId: input.artifactId,
    kind: "file_snapshot",
    locator: input.path,
    sha256: input.sha256,
    byteSize: input.byteSize,
    trustClass: input.trustClass ?? "L3",
    taintLevel: input.taintLevel ?? "none",
  });
  return { entry, handle: manifestHandle(entry) };
}
