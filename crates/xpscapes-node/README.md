# `xpscapes-node` (Pillar 5 — Embeddable & Standalone `xpscapes-node@1` HTTP Server)

Zero-dependency pure-Rust multi-threaded HTTP/1.1 server implementing the core `xpscapes-node@1` API surface:
- `GET /api/v1/health` & `GET /api/v1/info`
- `GET /api/v1/catalog`
- `GET /api/v1/identities` & `POST /api/v1/identities` (KeyLog v2 verification)
- `GET /api/v1/venues`, `POST /api/v1/venues`, `GET /api/v1/venues/<id>/history` (strict verify-before-parse via `xpscapes-protocol::venue`)
- `GET /api/v1/vault/<digest>` & `PUT /api/v1/vault/<digest>` (ciphertext-only CAS store with strict SHA-256 verification and size limits)
