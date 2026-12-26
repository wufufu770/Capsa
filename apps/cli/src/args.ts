/** Tiny dependency-free argv parser shared by all CLI commands. */
export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
}

export interface FlagSpec {
  /** Flags that take a value. `--flag=value` and `--flag value` both work. */
  value: string[];
  /** Boolean switches. */
  bool: string[];
  /** Short aliases mapped to long names (e.g. { p: "prompt" }). */
  alias?: Record<string, string>;
  /** Flags that may repeat and accumulate into an array. */
  repeat?: string[];
}

export function parseArgs(argv: string[], spec: FlagSpec): ParsedArgs {
  const value = new Set(spec.value);
  const bool = new Set(spec.bool);
  const repeat = new Set(spec.repeat ?? []);
  const alias = spec.alias ?? {};
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};

  const setFlag = (name: string, val: string | boolean): void => {
    if (repeat.has(name)) {
      const prev = flags[name];
      flags[name] = Array.isArray(prev) ? [...prev, String(val)] : [String(val)];
    } else {
      flags[name] = val;
    }
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      let name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      let inline: string | undefined = eq === -1 ? undefined : arg.slice(eq + 1);
      name = name.replace(/-/g, "_");
      if (alias[name]) name = alias[name]!;
      if (value.has(name)) {
        if (inline === undefined) {
          inline = argv[++i];
          if (inline === undefined) throw new Error(`flag --${name} requires a value`);
        }
        setFlag(name, inline);
      } else if (bool.has(name)) {
        if (inline !== undefined) setFlag(name, inline !== "false" && inline !== "0");
        else setFlag(name, true);
      } else {
        throw new Error(`unknown flag --${name}`);
      }
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1 && arg !== "-") {
      const short = arg.slice(1);
      const name = alias[short] ?? short.replace(/-/g, "_");
      if (value.has(name)) {
        const next = argv[++i];
        if (next === undefined) throw new Error(`flag -${short} requires a value`);
        setFlag(name, next);
      } else if (bool.has(name)) {
        setFlag(name, true);
      } else {
        throw new Error(`unknown flag -${short}`);
      }
      continue;
    }
    positionals.push(arg);
  }
  return { positionals, flags };
}

export function flagStr(parsed: ParsedArgs, name: string): string | undefined {
  const v = parsed.flags[name];
  return typeof v === "string" ? v : Array.isArray(v) ? v[v.length - 1] : undefined;
}

export function flagBool(parsed: ParsedArgs, name: string): boolean {
  const v = parsed.flags[name];
  return v === true || v === "true" || v === "1";
}

export function flagList(parsed: ParsedArgs, name: string): string[] {
  const v = parsed.flags[name];
  if (Array.isArray(v)) return v;
  if (typeof v === "string") return [v];
  return [];
}
