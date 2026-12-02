import pg from 'pg';
import { bad } from './errors.ts';

const iso = (text: string, utc: boolean): string => {
  const date = new Date(utc && !/[zZ]|[+-]\d\d(:?\d\d)?$/.test(text) ? `${text.replace(' ', 'T')}Z` : text);
  return Number.isNaN(date.getTime()) ? text : date.toISOString();
};

// The pg `types` option: plain-data values only (decimal strings, UTC ISO strings, base64, parsed json).
export const customTypes = {
  getTypeParser(oid: number, format?: 'text' | 'binary') {
    if (oid === 1184) return (text: string) => iso(text, false);
    if (oid === 1114) return (text: string) => iso(text, true);
    if (oid === 1082) return (text: string) => text;
    if (oid === 17)
      return (text: string) =>
        Buffer.from(text.startsWith('\\x') ? text.slice(2) : text, text.startsWith('\\x') ? 'hex' : 'binary').toString(
          'base64',
        );
    return pg.types.getTypeParser(oid, format as 'text');
  },
};

// A query parameter as pg should send it: scalars unchanged, arrays and objects as JSON text.
export function toParam(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      if (!Number.isFinite(value)) throw bad('a number parameter must be finite', { reason: 'bad_param' });
      return value;
    case 'object':
      return JSON.stringify(value);
    default:
      throw bad('a parameter must be plain data', { reason: 'bad_param' });
  }
}
