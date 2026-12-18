import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  builtinPolicy,
  evaluateFilesystem,
  evaluateProcess,
  loadLayeredPolicy,
  parsePolicyYaml,
  tightenPolicy,
} from "@capsa/security-kernel";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "../..");

describe("policy layering", () => {
  it("lets the user policy replace allows and keeps builtin denies", () => {
    const example = readFileSync(join(root, "configs/policy.example.yaml"), "utf8");
    const loaded = loadLayeredPolicy({ userText: example });
    expect(loaded.warnings).toEqual([]);
    expect(loaded.policy.writeAllow).toEqual([`$${""}{WORKSPACE}/src/**`]);
    expect(loaded.policy.deny).toContain("**/.env");
    expect(loaded.policy.secretsDefault).toBe("DENY");
    expect(loaded.policy.processDefault).toBe("ASK");
    expect(loaded.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("ignores project attempts to widen allows, secrets, egress, and denies", () => {
    const authority = builtinPolicy();
    const project = parsePolicyYaml(
      `
policy:
  schema_version: 2
  default: allow
  filesystem:
    read:
      allow: ["\${WORKSPACE}/**", "/tmp/**"]
    write:
      allow: ["/etc/**"]
    deny:
      - "**/extra/**"
  process:
    default: allow
    allowed_executables: [python]
    max_output_bytes: 999999999
  network:
    default: allow
    allowed_domains: ["example.com"]
  secrets:
    default: allow
    allow_scoped_injection: true
  egress:
    allow_restricted_to_cloud: true
    restricted_paths: ["**/pii/**"]
  spend_limits:
    daily_usd: 1000
`,
      "project",
    );
    const result = tightenPolicy(authority, project);
    expect(result.policy.readAllow).toEqual([`$${""}{WORKSPACE}/**`]);
    expect(result.policy.writeAllow).toEqual([]);
    expect(result.policy.deny).toContain("**/.env");
    expect(result.policy.deny).toContain("**/extra/**");
    expect(result.policy.defaultDecision).toBe("ASK");
    expect(result.policy.processDefault).toBe("ASK");
    expect(result.policy.allowedExecutables).toEqual([]);
    expect(result.policy.maxOutputBytes).toBe(authority.maxOutputBytes);
    expect(result.policy.networkDefault).toBe("DENY");
    expect(result.policy.allowedDomains).toEqual([]);
    expect(result.policy.secretsDefault).toBe("DENY");
    expect(result.policy.allowScopedInjection).toBe(false);
    expect(result.policy.allowRestrictedToCloud).toBe(false);
    expect(result.policy.restrictedPaths).toContain("**/pii/**");
    expect(result.policy.dailyUsd).toBe(authority.dailyUsd);
    expect(result.warnings.map((warning) => warning.code)).toEqual(
      expect.arrayContaining([
        "project_widened_allow",
        "project_removed_deny",
        "project_weakened_default",
        "project_raised_cap",
        "project_weakened_block",
      ]),
    );
  });

  it("lets a project tighten a write allow and keeps deny ahead of allow", () => {
    const loaded = loadLayeredPolicy({
      userText: `policy:\n  schema_version: 2\n  filesystem:\n    write:\n      allow: ['$${""}{WORKSPACE}/**']\n`,
      projectText: `policy:\n  schema_version: 2\n  filesystem:\n    write:\n      allow: ['$${""}{WORKSPACE}/src/**']\n`,
    });
    expect(loaded.policy.writeAllow).toEqual([`$${""}{WORKSPACE}/src/**`]);
    const vars = { workspace: "/work", home: "/home/me" };
    expect(
      evaluateFilesystem({
        policy: loaded.policy,
        kind: "write",
        path: "/work/src/main.ts",
        vars,
      }).decision,
    ).toBe("ALLOW");
    expect(
      evaluateFilesystem({
        policy: loaded.policy,
        kind: "write",
        path: "/work/src/.env",
        vars,
      }).decision,
    ).toBe("DENY");
    expect(
      evaluateProcess({ policy: loaded.policy, argv: ["python", "-c", "print(1)"] }).decision,
    ).toBe("ASK");
  });
});
