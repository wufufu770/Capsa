/**
 * Central budget validation (Capsa 2.0.1).
 *
 * Every budget-like field has exactly one unit, documented here:
 *
 * | field                                   | unit   | meaning                                         |
 * | --------------------------------------- | ------ | ----------------------------------------------- |
 * | budget.maxUsdPerTask/Day/Project        | USD    | spend limits (NOT tokens)                       |
 * | CLI --max-usd / RunOptions.maxUsd       | USD    | per-task spend limit override                   |
 * | budget.maxTokensPerTask                 | tokens | task token budget (Task Budget Ledger)          |
 * | RuntimeOptions.taskBudgetTokens         | tokens | runtime override of the task token budget       |
 * | delegation.gateRatio                    | ratio  | fraction in [0, 1]                              |
 * | delegation.gateCapTokens                | tokens | exploration trigger cap                         |
 * | delegation.maxLiveAgents                | count  | live agents incl. Main, hard limit 3            |
 * | delegation.maxSpawnsPerTask             | count  | branch spawns per task                          |
 * | delegate budget_tokens                  | tokens | Branch budget                                   |
 * | delegate capsule_budget_tokens          | tokens | capsule size budget                             |
 * | stage B verification budget             | tokens | ceil(branch budget * 0.08)                      |
 * | model context window / headroom         | tokens | per-request context capacity (NOT task budget)  |
 * | provider usage input/output tokens      | tokens | consumed tokens                                 |
 */

export type BudgetUnit = 'tokens' | 'usd' | 'ratio' | 'count';

export type BudgetIssueCode =
  | 'missing'
  | 'not_a_number'
  | 'nan'
  | 'infinite'
  | 'negative'
  | 'overflow'
  | 'not_integer'
  | 'ratio_out_of_range';

export interface BudgetValidation {
  ok: boolean;
  /** Sanitized value: the input when valid, otherwise the safe fallback. */
  value: number;
  code?: BudgetIssueCode;
  warning?: string;
}

export interface BudgetValidationOptions {
  field: string;
  unit: BudgetUnit;
  /** Value used when the input is missing or invalid. */
  fallback: number;
  /** Require an integer (counts, token counts). Default: true for tokens/count, false for usd/ratio. */
  integer?: boolean;
  /** Inclusive minimum. Default 0. */
  min?: number;
  /** Inclusive maximum (e.g. 1 for ratios). Default MAX_SAFE_INTEGER. */
  max?: number;
}

function describe(raw: unknown): string {
  if (typeof raw === 'number') return String(raw);
  if (typeof raw === 'string') return JSON.stringify(raw);
  if (raw === null) return 'null';
  return typeof raw;
}

/**
 * Validate one budget value. Never throws. Invalid input yields the fallback
 * plus an explicit warning naming the field, the unit and the reason.
 */
export function validateBudgetValue(raw: unknown, opts: BudgetValidationOptions): BudgetValidation {
  const integer = opts.integer ?? (opts.unit === 'tokens' || opts.unit === 'count');
  const min = opts.min ?? 0;
  const max = opts.max ?? (opts.unit === 'ratio' ? 1 : Number.MAX_SAFE_INTEGER);
  const fail = (code: BudgetIssueCode, why: string): BudgetValidation => ({
    ok: false,
    value: opts.fallback,
    code,
    warning: opts.field + ' (' + opts.unit + ') ' + why + '; using ' + opts.fallback,
  });
  if (raw === undefined || raw === null) return fail('missing', 'is missing');
  if (typeof raw !== 'number') return fail('not_a_number', 'value ' + describe(raw) + ' is not a number');
  if (Number.isNaN(raw)) return fail('nan', 'is NaN');
  if (!Number.isFinite(raw)) return fail('infinite', 'is ' + String(raw));
  if (Math.abs(raw) > Number.MAX_SAFE_INTEGER) return fail('overflow', 'value ' + String(raw) + ' exceeds Number.MAX_SAFE_INTEGER');
  if (raw < 0 && min >= 0) return fail('negative', 'value ' + String(raw) + ' is negative');
  if (integer && !Number.isInteger(raw)) return fail('not_integer', 'value ' + String(raw) + ' is not an integer');
  if (opts.unit === 'ratio' && (raw < 0 || raw > 1)) return fail('ratio_out_of_range', 'ratio ' + String(raw) + ' is outside [0, 1]');
  if (raw < min) return fail('negative', 'value ' + String(raw) + ' is below ' + min);
  if (raw > max) return fail(opts.unit === 'ratio' ? 'ratio_out_of_range' : 'overflow', 'value ' + String(raw) + ' is above ' + max);
  return { ok: true, value: raw };
}

/** Convenience: valid finite non-negative token count (safe integer). */
export function isValidTokenCount(raw: unknown): raw is number {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0;
}
