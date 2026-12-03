// Errors that cross the plugin boundary. Messages never carry a URL, a password or a certificate.
export type ErrorCode =
  | 'bad_input'
  | 'not_found'
  | 'conflict'
  | 'version_conflict'
  | 'precondition_failed'
  | 'payload_too_large'
  | 'forbidden'
  | 'unavailable'
  | 'unknown_method'
  | 'bad_cursor'
  | 'filter_not_allowed'
  | 'sort_not_allowed'
  | 'internal_error';

export class PluginError extends Error {
  code: ErrorCode;
  details: Record<string, unknown>;
  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'PluginError';
    this.code = code;
    this.details = details;
  }
}

export const bad = (message: string, details: Record<string, unknown> = {}) =>
  new PluginError('bad_input', message, details);

// Replaces every secret of four or more characters with *** and cuts the text at 500 characters.
export function redact(text: string, secrets: readonly string[] = []): string {
  let out = String(text);
  for (const secret of [...secrets].filter((s) => s.length >= 4).sort((a, b) => b.length - a.length))
    out = out.split(secret).join('***');
  out = out.replace(/(postgres(?:ql)?:\/\/[^:\s/@]*:)[^@\s/]*@/gi, '$1***@');
  out = out.replace(/-----BEGIN [A-Z ]+-----[\s\S]*?(-----END [A-Z ]+-----|$)/g, '***');
  return out.length > 500 ? `${out.slice(0, 500)}...` : out;
}

const CERT_CODES = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);
const NET_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'EAI_AGAIN',
  'EPIPE',
]);

const withConstraint = (error: { constraint?: string }, details: Record<string, unknown>) =>
  error.constraint ? { ...details, constraint: error.constraint } : details;

export function mapError(error: unknown, secrets: readonly string[] = []): PluginError {
  if (error instanceof PluginError) return error;
  const e = (error ?? {}) as { code?: string; message?: string; constraint?: string };
  const code = typeof e.code === 'string' ? e.code : '';
  const message = typeof e.message === 'string' ? e.message : '';
  const say = (text: string) => redact(text, secrets);
  if (CERT_CODES.has(code))
    return new PluginError('unavailable', say(`the server certificate was not accepted (${code})`), {
      reason: 'tls_certificate',
      tls_code: code,
      choices: ['paste_ca_pem', 'encrypted_unverified'],
    });
  if (/server does not support SSL/i.test(message))
    return new PluginError('unavailable', 'the server does not support TLS', { reason: 'tls_not_supported' });
  if (
    NET_CODES.has(code) ||
    /^08/.test(code) ||
    ['57P01', '57P02', '57P03', '53300'].includes(code) ||
    /connection terminated|timeout expired|timeout exceeded when trying to connect/i.test(message)
  )
    return new PluginError('unavailable', say('the database could not be reached'), {
      reason: 'connection',
      retryable: true,
      ...(NET_CODES.has(code) ? { net_code: code } : {}),
    });
  switch (code) {
    case '28P01':
    case '28000':
      return new PluginError('unavailable', 'the database refused the login', { reason: 'auth_failed' });
    case '55P03':
      return new PluginError('unavailable', 'a lock was not granted in time', {
        reason: 'lock_timeout',
        retryable: true,
      });
    case '57014':
      return new PluginError('unavailable', 'the statement ran past its time limit', {
        reason: 'statement_timeout',
        retryable: true,
      });
    case '40001':
    case '40P01':
      return new PluginError('conflict', 'the transaction conflicted with another one', {
        reason: code === '40P01' ? 'deadlock' : 'serialization',
        retryable: true,
      });
    case '23505':
      return new PluginError('conflict', say('a unique value already exists'), withConstraint(e, { reason: 'unique' }));
    case '23503':
      return new PluginError(
        'conflict',
        'a referenced row is missing or still used',
        withConstraint(e, { reason: 'foreign_key' }),
      );
    case '23502':
      return new PluginError('bad_input', 'a required value is missing', withConstraint(e, { reason: 'not_nullable' }));
    case '22003':
      return new PluginError('bad_input', 'a number is out of range', { reason: 'out_of_range' });
    case '23514':
      return new PluginError('bad_input', 'a value is out of range', withConstraint(e, { reason: 'out_of_range' }));
    case '42501':
      return new PluginError('forbidden', 'the database role may not do this', { reason: 'permission' });
    case '42P01':
      return new PluginError('bad_input', say('a table does not exist'), { reason: 'unknown_table' });
    default:
      if (/^(22|42)/.test(code))
        return new PluginError('bad_input', 'the statement was refused', {
          reason: 'statement',
          sqlstate: code,
        });
      return new PluginError('internal_error', 'the database call failed', code ? { sqlstate: code } : {});
  }
}
