import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  indexUserSkills,
  loadUserSkill,
  skillIndexPrompt,
  skillPrefixHash,
} from "@capsa/agent-core";
import { loadUserHooks, tightenWithHook } from "@capsa/security-kernel";
import { afterEach, describe, expect, it } from "vitest";

describe("user-level skills and hooks", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories) rmSync(directory, { recursive: true, force: true });
    directories.length = 0;
  });

  it("indexes skill metadata without loading bodies and ignores workspace hooks", () => {
    const root = mkdtempSync(join(tmpdir(), "capsa-skill-"));
    directories.push(root);
    const configDir = join(root, "config");
    const workspace = join(root, "work");
    mkdirSync(join(configDir, "skills", "review"), { recursive: true });
    mkdirSync(join(workspace, ".capsa"), { recursive: true });
    writeFileSync(
      join(configDir, "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: Review a patch\ntriggers: [review]\n---\nSECRET_SKILL_BODY\n",
    );
    writeFileSync(
      join(workspace, "hooks.yaml"),
      "hooks:\n  pre_tool:\n    command: ['/bin/echo', 'ALLOW']\n",
    );
    writeFileSync(
      join(configDir, "hooks.yaml"),
      "hooks:\n  pre_tool:\n    command: ['/bin/echo', 'DENY']\n",
    );

    const catalog = indexUserSkills({ configDir, workspaceRoot: workspace });
    expect(catalog.index).toEqual([
      { name: "review", description: "Review a patch", triggers: ["review"] },
    ]);
    const index = skillIndexPrompt(catalog.index);
    expect(index).toContain("review: Review a patch");
    expect(index).not.toContain("SECRET_SKILL_BODY");
    const before = skillPrefixHash(`system\n${index}`, ["read_file", "load_skill"]);
    const loaded = loadUserSkill(configDir, "review");
    expect(loaded.body).toContain("SECRET_SKILL_BODY");
    const after = skillPrefixHash(`system\n${index}`, ["read_file", "load_skill"]);
    expect(after).toBe(before);

    const hooks = loadUserHooks({ configDir, workspaceRoot: workspace });
    expect(hooks.ignoredWorkspaceFiles.some((path) => path.endsWith("hooks.yaml"))).toBe(true);
    expect(hooks.hooks).toHaveLength(1);
    expect(hooks.hooks[0]?.command).toEqual(["/bin/echo", "DENY"]);
    expect(tightenWithHook("ALLOW", "DENY")).toBe("DENY");
    expect(tightenWithHook("DENY", "ALLOW")).toBe("DENY");
  });
});
