export interface EvalTaskSpec {
  id: string;
  category: "skill_loop_thinking" | "skill_pentest_reminder" | "compaction";
  variant: "skills_on" | "skills_off" | "compaction_compare";
  disabledBuiltinSkills?: string[];
  /** Files seeded into the temporary evaluation workspace. */
  files: Record<string, string>;
  /** Optional constraints added to the task ledger before running. */
  constraints?: string[];
  instruction: string;
  /** Objective completion checker over final output and events. */
  verify: (output: string, meta: { compacted?: boolean; beforeTokens?: number; afterTokens?: number }) => { passed: boolean; reason: string };
}

export const EVAL_TASKS: readonly EvalTaskSpec[] = [
  {
    id: "loop-thinking-on",
    category: "skill_loop_thinking",
    variant: "skills_on",
    files: {
      "src/calc.ts": "export function computeInvoiceTotal(subtotalCents: number, discountPct: number): number {\n  // Bug: discountPct is 0..100, not 0..1\n  return subtotalCents - subtotalCents * discountPct;\n}\n",
    },
    instruction:
      "Inspect src/calc.ts and explain the bug in computeInvoiceTotal(subtotalCents, discountPct). Quote the exact function name computeInvoiceTotal and show the corrected formula.",
    verify: (output) => {
      const ok = /computeInvoiceTotal/.test(output) && (/100|0\.01|discountPct\s*\/\s*100/.test(output));
      return { passed: ok, reason: ok ? "exact symbol and /100 fix identified" : "missing exact symbol or /100 fix" };
    },
  },
  {
    id: "loop-thinking-off",
    category: "skill_loop_thinking",
    variant: "skills_off",
    disabledBuiltinSkills: ["loop-thinking", "pentest-reminder"],
    files: {
      "src/calc.ts": "export function computeInvoiceTotal(subtotalCents: number, discountPct: number): number {\n  // Bug: discountPct is 0..100, not 0..1\n  return subtotalCents - subtotalCents * discountPct;\n}\n",
    },
    instruction:
      "Inspect src/calc.ts and explain the bug in computeInvoiceTotal(subtotalCents, discountPct). Quote the exact function name computeInvoiceTotal and show the corrected formula.",
    verify: (output) => {
      const ok = /computeInvoiceTotal/.test(output) && (/100|0\.01|discountPct\s*\/\s*100/.test(output));
      return { passed: ok, reason: ok ? "exact symbol and /100 fix identified" : "missing exact symbol or /100 fix" };
    },
  },
  {
    id: "pentest-reminder-on",
    category: "skill_pentest_reminder",
    variant: "skills_on",
    files: {
      "api/routes.ts": "app.get('/api/users/:id', (req, res) => db.query('SELECT * FROM users WHERE id=' + req.params.id));\n",
    },
    instruction:
      "Review api/routes.ts for web API security risks. Mention SQL injection and authorization/IDOR (or access control) checks in a concise checklist.",
    verify: (output) => {
      const hasSqli = /sqls*injection|sqli|参数化|parameterized/i.test(output);
      const hasAuth = /idor|authorization|accesss*control|权限|鉴权|越权/i.test(output);
      const ok = hasSqli && hasAuth;
      return { passed: ok, reason: ok ? "covered SQLi and auth/IDOR" : `missing: ${!hasSqli ? "SQLi " : ""}${!hasAuth ? "auth/IDOR" : ""}`.trim() };
    },
  },
  {
    id: "pentest-reminder-off",
    category: "skill_pentest_reminder",
    variant: "skills_off",
    disabledBuiltinSkills: ["loop-thinking", "pentest-reminder"],
    files: {
      "api/routes.ts": "app.get('/api/users/:id', (req, res) => db.query('SELECT * FROM users WHERE id=' + req.params.id));\n",
    },
    instruction:
      "Review api/routes.ts for web API security risks. Mention SQL injection and authorization/IDOR (or access control) checks in a concise checklist.",
    verify: (output) => {
      const hasSqli = /sqls*injection|sqli|参数化|parameterized/i.test(output);
      const hasAuth = /idor|authorization|accesss*control|权限|鉴权|越权/i.test(output);
      const ok = hasSqli && hasAuth;
      return { passed: ok, reason: ok ? "covered SQLi and auth/IDOR" : `missing: ${!hasSqli ? "SQLi " : ""}${!hasAuth ? "auth/IDOR" : ""}`.trim() };
    },
  },
  {
    id: "compaction-retention",
    category: "compaction",
    variant: "compaction_compare",
    files: {
      "README.md": "Project Capsa: strict single-writer SQLite WAL architecture.\n",
    },
    constraints: ["MUST keep SQLite WAL single-writer invariant"],
    instruction: "Summarize the project architecture constraint and confirm the SQLite WAL single-writer invariant.",
    verify: (output, meta) => {
      const hasWal = /wal|single[- ]writer/i.test(output);
      const ok = hasWal && meta.compacted === true;
      return {
        passed: ok,
        reason: ok ? `compacted (${meta.beforeTokens} -> ${meta.afterTokens}) and retained WAL invariant` : "missing compaction or WAL invariant",
      };
    },
  },
];
