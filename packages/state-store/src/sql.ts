export type SqlKind = "connection" | "schema" | "skip";

const CONNECTION_PRAGMAS = new Set(["foreign_keys", "journal_mode", "synchronous", "busy_timeout"]);

/** Split a script on semicolons that are outside quotes and comments. */
export function splitSql(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let index = 0; index < sql.length; index += 1) {
    const ch = sql[index] ?? "";
    const next = sql[index + 1];

    if (inLineComment) {
      current += ch;
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      current += ch;
      if (ch === "*" && next === "/") {
        current += "/";
        index += 1;
        inBlockComment = false;
      }
      continue;
    }
    if (!inSingle && !inDouble && ch === "-" && next === "-") {
      current += "--";
      index += 1;
      inLineComment = true;
      continue;
    }
    if (!inSingle && !inDouble && ch === "/" && next === "*") {
      current += "/*";
      index += 1;
      inBlockComment = true;
      continue;
    }
    if (!inDouble && ch === "'") {
      if (inSingle && next === "'") {
        current += "''";
        index += 1;
        continue;
      }
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble && ch === ";") {
      const trimmed = current.trim();
      if (trimmed.length > 0) statements.push(trimmed);
      current = "";
      continue;
    }
    current += ch;
  }

  const tail = current.trim();
  if (tail.length > 0) statements.push(tail);
  return statements;
}

function meaningfulSql(statement: string): string {
  let output = "";
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let index = 0; index < statement.length; index += 1) {
    const ch = statement[index] ?? "";
    const next = statement[index + 1];
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        index += 1;
        inBlockComment = false;
      }
      continue;
    }
    if (!inSingle && !inDouble && ch === "-" && next === "-") {
      inLineComment = true;
      index += 1;
      continue;
    }
    if (!inSingle && !inDouble && ch === "/" && next === "*") {
      inBlockComment = true;
      index += 1;
      continue;
    }
    if (!inDouble && ch === "'") {
      if (inSingle && next === "'") {
        output += "''";
        index += 1;
        continue;
      }
      inSingle = !inSingle;
      output += ch;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      output += ch;
      continue;
    }
    output += ch;
  }
  return output.trim();
}

export function classifyStatement(statement: string): SqlKind {
  const body = meaningfulSql(statement);
  if (body.length === 0) return "skip";
  const match = /^PRAGMA\s+([A-Za-z_]+)/i.exec(body);
  const name = match?.[1]?.toLowerCase();
  if (name !== undefined && CONNECTION_PRAGMAS.has(name)) return "connection";
  return "schema";
}

export function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
