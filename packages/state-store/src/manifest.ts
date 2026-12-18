import { fileLines } from "@capsa/shared-types";
import type { CasStore } from "./cas.js";

export function readCasText(cas: CasStore, sha256: string): string {
  return Buffer.from(cas.get(sha256)).toString("utf8");
}

export function readCasLineRange(
  cas: CasStore,
  sha256: string,
  startLine: number,
  endLine: number,
): string {
  return fileLines(readCasText(cas, sha256))
    .slice(Math.max(0, startLine - 1), endLine)
    .join("\n");
}
