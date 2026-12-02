import { bad } from './errors.ts';

// Skips a quoted run starting at `start` (the opening quote); a doubled quote stays inside; backslash escapes only for E strings.
function skipQuoted(sql: string, start: number, quote: string, backslash: boolean): number {
  let i = start + 1;
  while (i < sql.length) {
    if (backslash && sql[i] === '\\') {
      i += 2;
      continue;
    }
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return sql.length;
}

// Turns `?` into $1, $2, ... outside strings, quoted identifiers, dollar quotes and comments; `??` is a literal question mark.
export function translate(sql: string, paramCount: number): string {
  let out = '';
  let n = 0;
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    const d = sql[i + 1];
    let end = -1;
    if (c === "'")
      end = skipQuoted(sql, i, "'", /[Ee]/.test(sql[i - 1] ?? '') && !/[A-Za-z0-9_]/.test(sql[i - 2] ?? ''));
    else if (c === '"') end = skipQuoted(sql, i, '"', false);
    else if (c === '-' && d === '-') {
      const nl = sql.indexOf('\n', i);
      end = nl < 0 ? sql.length : nl;
    } else if (c === '/' && d === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < sql.length && depth > 0) {
        if (sql[j] === '/' && sql[j + 1] === '*') {
          depth += 1;
          j += 2;
        } else if (sql[j] === '*' && sql[j + 1] === '/') {
          depth -= 1;
          j += 2;
        } else j += 1;
      }
      end = j;
    } else if (c === '$') {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tag) {
        const close = sql.indexOf(tag[0], i + tag[0].length);
        end = close < 0 ? sql.length : close + tag[0].length;
      }
    }
    if (end >= 0) {
      out += sql.slice(i, end);
      i = end;
      continue;
    }
    if (c === '?') {
      if (d === '?') {
        out += '?';
        i += 2;
        continue;
      }
      n += 1;
      out += `$${n}`;
      i += 1;
      continue;
    }
    out += c;
    i += 1;
  }
  if (n !== paramCount)
    throw bad(`the statement has ${n} parameter markers but ${paramCount} values were given`, {
      reason: 'param_count',
    });
  return out;
}

const ISOLATION = {
  read_committed: 'READ COMMITTED',
  repeatable_read: 'REPEATABLE READ',
  serializable: 'SERIALIZABLE',
} as const;
const SCOPE_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const literal = (value: string | null | undefined): string => {
  const text = value ?? '';
  if (text !== '' && !SCOPE_ID.test(text))
    throw bad('a scope id holds a character that is not allowed', { reason: 'bad_scope' });
  return `'${text.replace(/'/g, "''")}'`;
};
const whole = (name: string, value: unknown): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0)
    throw bad(`${name} must be a whole non-negative number`, { reason: 'bad_timeout' });
  return value;
};

export interface BeginOptions {
  isolation?: keyof typeof ISOLATION;
  lock_timeout_ms?: number;
  statement_timeout_ms?: number;
  scope?: { tenant_id?: string | null; store_id?: string | null } | null;
}

// One string for the simple protocol: the transaction start, optional local timeouts and the scope context.
export function beginSql(options: BeginOptions = {}): string {
  const level = options.isolation === undefined ? 'READ COMMITTED' : ISOLATION[options.isolation];
  if (!level) throw bad('unknown isolation level', { reason: 'bad_isolation' });
  const parts = [`BEGIN ISOLATION LEVEL ${level}`];
  if (options.lock_timeout_ms !== undefined)
    parts.push(`SET LOCAL lock_timeout = ${whole('lock_timeout_ms', options.lock_timeout_ms)}`);
  if (options.statement_timeout_ms !== undefined)
    parts.push(`SET LOCAL statement_timeout = ${whole('statement_timeout_ms', options.statement_timeout_ms)}`);
  if (options.scope)
    parts.push(
      `SELECT set_config('app.tenant', ${literal(options.scope.tenant_id)}, true), set_config('app.store', ${literal(options.scope.store_id)}, true)`,
    );
  return parts.join('; ');
}
