import { type CliIo, formatVersion, helpText, readCliVersion, runCli } from "@capsa/cli";
import { describe, expect, it } from "vitest";

async function capture(
  argv: readonly string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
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
  return { code: await runCli(argv, io), stdout: out.join(""), stderr: err.join("") };
}

describe("capsa cli", () => {
  it("prints help", async () => {
    const help = await capture(["--help"]);
    const short = await capture(["-h"]);
    for (const result of [help, short]) {
      expect(result.code).toBe(0);
      expect(result.stdout).toBe(helpText());
      expect(result.stdout).toContain("capsa");
      for (const command of ["run", "resume", "undo", "status", "connect"]) {
        expect(result.stdout).toContain(command);
      }
      expect(result.stdout).not.toMatch(/tui/i);
    }
  });

  it("opens the interactive workspace when no subcommand is given", async () => {
    const bare = await capture([]);
    expect(bare.code).toBe(0);
    expect(bare.stdout.startsWith("◤ capsa\n")).toBe(true);
    expect(bare.stdout).toContain("Limited");
    expect(bare.stdout).not.toMatch(/tui/i);
    expect(bare.stdout).not.toContain("Usage:");
  });

  it("prints the version", async () => {
    const result = await capture(["--version"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(formatVersion(readCliVersion()));
    expect(result.stdout).toMatch(/^capsa 0\.1\.0-phase1\n$/);
  });

  it("rejects an unknown command and requires a provider for connect", async () => {
    expect((await capture(["missing"])).code).toBe(1);
    const connect = await capture(["connect"]);
    expect(connect.code).toBe(1);
    expect(connect.stderr).toContain("--provider");
    expect(connect.stderr).not.toMatch(/tui/i);
    const run = await capture(["run"]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("-p");
  });
});
