import { isIP } from 'node:net';
import type { PoolConfig } from 'pg';
import { bad } from './errors.ts';
import { customTypes } from './values.ts';

export type TlsMode = 'verify-full' | 'verify-ca-pinned' | 'encrypted-unverified' | 'plain-local';
export interface Descriptor {
  runtime_url: string;
  owner_url?: string;
  pooled: boolean;
  tls_mode: TlsMode;
  ca_pem?: string;
  acknowledge_unverified?: boolean;
  local?: boolean;
}
export type Role = 'runtime' | 'owner';

const LOOPBACK = /^(localhost|::1|127(\.\d{1,3}){3})$/i;
const URL_TLS_PARAMS = [
  'sslmode',
  'ssl',
  'sslcert',
  'sslkey',
  'sslrootcert',
  'sslcrl',
  'sslpassword',
  'uselibpqcompat',
  'options',
];

export function tlsOptions(d: Descriptor, host: string): false | Record<string, unknown> {
  const servername = isIP(host) ? undefined : host;
  switch (d.tls_mode) {
    case 'plain-local':
      if (!LOOPBACK.test(host) && d.local !== true)
        throw bad('a plain connection is allowed only to a loopback host or a host the operator flagged as local', {
          reason: 'plain_refused',
        });
      return false;
    case 'encrypted-unverified':
      if (d.acknowledge_unverified !== true)
        throw bad('encrypted-unverified needs the typed acknowledgement', { reason: 'acknowledgement_missing' });
      return { rejectUnauthorized: false };
    case 'verify-ca-pinned':
      if (typeof d.ca_pem !== 'string' || !d.ca_pem.includes('-----BEGIN CERTIFICATE-----'))
        throw bad('verify-ca-pinned needs a PEM certificate in ca_pem', { reason: 'ca_missing' });
      return { rejectUnauthorized: true, ca: d.ca_pem, servername };
    case 'verify-full':
      return { rejectUnauthorized: true, servername };
    default:
      throw bad('unknown tls_mode', { reason: 'bad_tls_mode' });
  }
}

// Every connection setting comes from the descriptor. The URL carries no TLS parameter: the mode is chosen once, in tls_mode.
export function poolConfig(d: Descriptor, role: Role): PoolConfig {
  const text = role === 'owner' ? d.owner_url : d.runtime_url;
  if (!text) throw bad(`the ${role} URL is missing`, { reason: `${role}_url_missing` });
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw bad(`the ${role} URL is not a valid URL`, { reason: 'bad_url', role });
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:')
    throw bad('the URL must start with postgres:// or postgresql://', { reason: 'bad_url', role });
  for (const name of URL_TLS_PARAMS)
    if (url.searchParams.has(name))
      throw bad(`the URL must not carry ${name}; choose the TLS mode with tls_mode`, {
        reason: 'url_tls_parameter',
        role,
      });
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const decode = (part: string): string => {
    try {
      return decodeURIComponent(part);
    } catch {
      throw bad(`the ${role} URL is not a valid URL`, { reason: 'bad_url', role });
    }
  };
  const user = decode(url.username);
  const password = decode(url.password);
  const database = decode(url.pathname.slice(1));
  if (!host || !user || !database)
    throw bad('the URL needs a host, a user and a database', { reason: 'bad_url', role });
  if (!password && d.tls_mode !== 'plain-local')
    throw bad('the URL needs a password', { reason: 'password_missing', role });
  return {
    host,
    port: url.port ? Number(url.port) : 5432,
    user,
    password: password || undefined,
    database,
    ssl: tlsOptions(d, host),
    max: role === 'owner' ? 2 : 20,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    // A pooler refuses unknown startup parameters, so a pooled connection is limited on the client side.
    ...(d.pooled ? { query_timeout: 30_000 } : { statement_timeout: 30_000 }),
    application_name: 'database-postgres',
    types: customTypes as never,
  };
}

export const secretsOf = (d: Descriptor): string[] => {
  const out = [d.runtime_url, d.owner_url ?? ''];
  for (const text of [...out]) {
    try {
      const u = new URL(text);
      if (u.password) out.push(u.password);
      try {
        const decoded = decodeURIComponent(u.password);
        if (decoded) out.push(decoded, encodeURIComponent(decoded));
      } catch {
        /* malformed escape — leave the raw form only */
      }
    } catch {
      /* not a URL */
    }
  }
  if (d.ca_pem) out.push(d.ca_pem);
  return out.filter(Boolean);
};
