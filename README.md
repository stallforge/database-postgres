# database-postgres

The official PostgreSQL provider for the `database` slot. It answers the ten handlers of the slot
shape: `ping`, `test_connection`, `query`, `begin`, `tx_query`, `commit`, `rollback`, `execute`,
`migrate` and `close`. It never starts a server and never touches a database it was not given.

Status: version 0.1.0. Trust tier 0: the bundle runs in the host process and is allowed only by its
hash, so it stays Partial until signatures exist.

## What it does

- One connection descriptor is sent on every call: `runtime_url`, an optional `owner_url`, `pooled`,
  `tls_mode`, and for pinned or unverified modes `ca_pem` or `acknowledge_unverified`. The runtime URL
  is used for data and the owner URL only for migrations and the connection probe.
- `execute` runs the eight data operations (`get`, `list`, `insert`, `insert_if_absent`, `update`,
  `delete`, `batch`, `adjust`). Every table carries tenant and store columns and forced row-level
  security; the scope is set inside the transaction that runs the operation. Integer columns may
  declare `min` (a safe integer). Counters, stock and balances should use `min: 0`; without it an
  adjust that has no `require` guard can push the value negative. Changing `min` on an existing
  column is refused by migrate like a type change.

- `migrate` creates and extends tables additively under a global advisory lock. It never drops or
  rewrites anything and refuses an unsafe change with the list of problems.
- `test_connection` reports reachability, version, TLS, role safety, the owner role, pooler detection
  and the transaction lock, and whether the database is empty. It never echoes a URL or a password.
- Transactions are handles (`tx_<id>`). At most 20 are open; an idle handle is rolled back after 30 s.

## TLS modes

| Mode                   | Meaning                                                          |
| ---------------------- | ---------------------------------------------------------------- |
| `verify-full`          | Encrypted; the certificate chain and the host name are verified. |
| `verify-ca-pinned`     | Encrypted; the chain is verified against the PEM in `ca_pem`.    |
| `encrypted-unverified` | Encrypted, not verified. Needs `acknowledge_unverified: true`.   |
| `plain-local`          | No TLS. Only for a loopback host or when `local: true` is set.   |

TLS parameters in the URL are refused; the mode is chosen once, in `tls_mode`. There is no fallback
from one mode to another.

## Build and the bundle hash

```sh
npm run build
node tools/print-hash.mjs
```

The build produces one reproducible file under `dist/database-postgres-0.1.0/`. The second command
prints the sha256 and the byte count that the image allow-list pins. The bundle is loaded with the
`database-driver` scan profile, which lets it use the network built-ins and `process.env`; the scan
is a guardrail for this bundle, not a sandbox.

## Tests

`npm test` builds first and then runs the tests against a real PostgreSQL.

- Without configuration the tests start a container with Docker (`PG_TEST_MAJOR`, default 18).
- `PG_TEST_ADMIN_URL` points them at an existing server instead; it must allow a superuser with
  trust authentication on loopback. The TLS tests need to start their own container and are not run
  against a shared server.
- The pooler test uses `edoburu/pgbouncer:v1.23.1-p1` and is reported as not run when the image is
  not present.

The continuous integration runs PostgreSQL 16 and 18 on Node 26.13.0 and 24.15.0; the nightly run adds
PostgreSQL 19.

## Third-party notices

`THIRD_PARTY_NOTICES.md` lists the packages in the bundle. `node tools/notices.mjs --check` keeps it in
step with the lock file.

## Contributing and license

Apache-2.0. Commits are signed and carry a DCO sign-off (`git commit -s`); see `DCO`.

## About the name

The product name is a placeholder until the owner confirms it. It appears in source code only through
the brand module of the contracts package. Metadata files, such as this readme, the package manifest
and the changelog, may carry it.
