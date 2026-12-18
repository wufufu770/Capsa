import { type CliIo, formatVersion, helpText, readCliVersion, runCli } from "@capsa/cli";
import { describe, expect, it } from "vitest";

function capture(argv: readonly string[]): { code: number; stdout: string; stderr: string } {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (text) => {
      out.push(text);
    },
    stderr: (text) => {
      err.push(text);
    },
  };
  return { code: runCli(argv, io), stdout: out.join(""), stderr: err.join("") };
}

describe("capsa cli", () => {
  it("prints help", () => {
    const help = capture(["--help"]);
    const short = capture(["-h"]);
    const bare = capture([]);
    for (const result of [help, short, bare]) {
      expect(result.code).toBe(0);
      expect(result.stdout).toBe(helpText());
      expect(result.stdout).toContain("capsa");
      for (const command of ["run", "resume", "undo", "status", "connect"]) {
        expect(result.stdout).toContain(command);
      }
      expect(result.stdout).not.toMatch(/tui/i);
    }
  });

  it("prints the version", () => {
    const result = capture(["--version"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(formatVersion(readCliVersion()));
    expect(result.stdout).toMatch(/^capsa 0\.0\.0-phase0\n$/);
  });

  it("registers the phase 1 commands without running them", () => {
    for (const command of ["run", "resume", "undo", "status", "connect"]) {
      const result = capture([command, "-p", "--output", "jsonl"]);
      expect(result.code).toBe(3);
      expect(result.stderr).toContain(command);
      expect(result.stderr).toContain("not implemented");
    }
    expect(capture(["missing"]).code).toBe(1);
  });
});
