# Changelog

## 0.1.0

### Added

- The PostgreSQL provider for the database slot: connection descriptor with four TLS modes, pooled
  and direct connections, transaction handles, `test_connection`, additive scoped migrations with
  row-level security, and the eight data operations including the guarded `adjust`.
- A single-file bundle that passes the driver scan profile, and `tools/print-hash.mjs` for its hash.
- `THIRD_PARTY_NOTICES.md` and its check.
- Continuous integration on PostgreSQL 16 and 18, and a nightly run that adds PostgreSQL 19.

### Migration notes

- First release. Install beside the runtime image or from the registry; pin the published bundle hash
  in the runtime image allow-list before enabling the plugin.
