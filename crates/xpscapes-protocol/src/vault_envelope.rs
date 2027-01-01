//! Hybrid Post-Quantum Vault Envelope (`vault-envelope@1`, `stanza@1`, `XPV1` ciphertext blobs,
//! and `private-cas-manifest@1`) parser, validator, and canonical encoder.
//!
//! Matches `packages/protocol/src/modules/vault/_services/vault.ts` bit-for-bit:
//! - Sole KEM suite: `hybrid-mlkem1024-x25519@1` (never mixes classical-only and PQ recipients).
//! - Envelope IDs: `env1:<64 hex SHA-256 of canonical csexp1 bytes>`.
//! - Ciphertext IDs: `cipher1:<64 hex SHA-256 of raw XPV1 STREAM bytes>`.
//! - STREAM chunk framing: `"XPV1"` (4B) || `salt` (32B) || repeated `[len: u32 BE <= 65536][ct: len][tag: 16B]`.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use crate::csexp1::{
    c_record, decode_canonical, encode_canonical, read_canonical_record, CanonicalValue,
};
use crate::sha256::{is_lower_hex, is_prefixed_hex64, sha256, to_hex};

pub const VAULT_NAMESPACE: &str = "xpscapes-vault@1";
pub const VAULT_KEM_SUITE: &str = "hybrid-mlkem1024-x25519@1";
pub const VAULT_ENVELOPE_TAG: &str = "vault-envelope@1";
pub const VAULT_STANZA_TAG: &str = "stanza@1";
pub const VAULT_PRIVATE_MANIFEST_TAG: &str = "private-cas-manifest@1";
pub const VAULT_PRIVATE_REF_TAG: &str = "private-ref@1";
pub const CIPHER_MAGIC: [u8; 4] = *b"XPV1";
pub const VAULT_CHUNK_SIZE: usize = 64 * 1024;
pub const VAULT_SALT_BYTES: usize = 32;
pub const VAULT_COMMITMENT_BYTES: usize = 32;
pub const VAULT_NONCE_BYTES: usize = 12;
pub const VAULT_TAG_BYTES: usize = 16;
pub const VAULT_MIN_WRAPPED_CEK_BYTES: usize = 32 + VAULT_TAG_BYTES;
pub const MAX_VAULT_STANZAS: usize = 128;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultStanza {
    pub recipient_id: String,
    pub suite: String,
    pub eph_x25519: Vec<u8>,
    pub pq_ciphertext: Vec<u8>,
    pub wrap_nonce: Vec<u8>,
    pub wrapped_cek: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultEnvelope {
    pub envelope_id: String,
    pub ciphertext_id: String,
    pub commitment: [u8; VAULT_COMMITMENT_BYTES],
    pub stanzas: Vec<VaultStanza>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CiphertextHeader {
    pub ciphertext_id: String,
    pub salt: [u8; VAULT_SALT_BYTES],
    pub chunk_count: usize,
    pub plaintext_bytes: usize,
    pub total_bytes: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrivateManifestEntry {
    pub scope: String,
    pub ciphertext_id: String,
    pub envelope_id: String,
    pub cipher_bytes: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultEnvelopeError(pub String);

impl fmt::Display for VaultEnvelopeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for VaultEnvelopeError {}

pub fn is_cipher_id(id: &str) -> bool {
    is_prefixed_hex64(id, "cipher1:")
}

pub fn is_envelope_id(id: &str) -> bool {
    is_prefixed_hex64(id, "env1:")
}

pub fn is_vault_key_id(id: &str) -> bool {
    id.strip_prefix("vaultkey1:")
        .is_some_and(|hex| is_lower_hex(hex, 32))
}

pub fn compute_envelope_id(envelope_bytes: &[u8]) -> String {
    format!("env1:{}", to_hex(&sha256(envelope_bytes)))
}

pub fn compute_ciphertext_id(cipher_bytes: &[u8]) -> String {
    format!("cipher1:{}", to_hex(&sha256(cipher_bytes)))
}

/// Parses and validates a canonical `csexp1` `vault-envelope@1` key envelope.
pub fn parse_vault_envelope(bytes: &[u8]) -> Result<VaultEnvelope, VaultEnvelopeError> {
    let root = decode_canonical(bytes).map_err(|e| VaultEnvelopeError(e.to_string()))?;
    let reencoded =
        encode_canonical(&root).map_err(|e| VaultEnvelopeError(e.to_string()))?;
    if reencoded.as_slice() != bytes {
        return Err(VaultEnvelopeError(
            "Vault key envelope is not in canonical csexp1 form.".into(),
        ));
    }
    let rec = read_canonical_record(&root, Some(VAULT_ENVELOPE_TAG))
        .map_err(|e| VaultEnvelopeError(format!("Malformed vault key envelope: {e}")))?;

    const ENVELOPE_FIELDS: [&str; 3] = ["ciphertextId", "commitment", "stanzas"];
    if rec.fields.len() != ENVELOPE_FIELDS.len()
        || !ENVELOPE_FIELDS.iter().all(|k| rec.fields.contains_key(*k))
    {
        return Err(VaultEnvelopeError("Malformed vault key envelope.".into()));
    }

    let CanonicalValue::Str(ciphertext_id) = &rec.fields["ciphertextId"] else {
        return Err(VaultEnvelopeError(
            "Vault envelope ciphertextId must be a string.".into(),
        ));
    };
    if !is_cipher_id(ciphertext_id) {
        return Err(VaultEnvelopeError(
            "Vault envelope ciphertextId must be cipher1:<64 hex>.".into(),
        ));
    }

    let CanonicalValue::Bytes(commitment_vec) = &rec.fields["commitment"] else {
        return Err(VaultEnvelopeError(
            "Vault envelope commitment must be raw bytes.".into(),
        ));
    };
    let commitment: [u8; VAULT_COMMITMENT_BYTES] = commitment_vec
        .as_slice()
        .try_into()
        .map_err(|_| VaultEnvelopeError("Vault envelope commitment must be 32 bytes.".into()))?;

    let CanonicalValue::List(raw_stanzas) = &rec.fields["stanzas"] else {
        return Err(VaultEnvelopeError(
            "Vault envelope stanzas must be a list.".into(),
        ));
    };
    if raw_stanzas.is_empty() || raw_stanzas.len() > MAX_VAULT_STANZAS {
        return Err(VaultEnvelopeError(
            "Vault envelope must contain between 1 and 128 PQ recipient stanzas.".into(),
        ));
    }

    const STANZA_FIELDS: [&str; 6] = [
        "ephX25519",
        "pqCiphertext",
        "recipientId",
        "suite",
        "wrapNonce",
        "wrappedCek",
    ];
    let mut stanzas = Vec::with_capacity(raw_stanzas.len());
    let mut seen_recipients = BTreeSet::new();
    for item in raw_stanzas {
        let srec = read_canonical_record(item, Some(VAULT_STANZA_TAG))
            .map_err(|_| VaultEnvelopeError("Malformed vault key stanza.".into()))?;
        if srec.fields.len() != STANZA_FIELDS.len()
            || !STANZA_FIELDS.iter().all(|k| srec.fields.contains_key(*k))
        {
            return Err(VaultEnvelopeError("Malformed vault key stanza.".into()));
        }
        let CanonicalValue::Str(recipient_id) = &srec.fields["recipientId"] else {
            return Err(VaultEnvelopeError("Malformed stanza recipientId.".into()));
        };
        if !is_vault_key_id(recipient_id) {
            return Err(VaultEnvelopeError(
                "Stanza recipientId must be vaultkey1:<32 hex>.".into(),
            ));
        }
        if !seen_recipients.insert(recipient_id.clone()) {
            return Err(VaultEnvelopeError(format!(
                "Duplicate recipientId stanza in vault envelope: {recipient_id}"
            )));
        }
        let CanonicalValue::Str(suite) = &srec.fields["suite"] else {
            return Err(VaultEnvelopeError("Malformed stanza suite.".into()));
        };
        if suite != VAULT_KEM_SUITE {
            return Err(VaultEnvelopeError(format!(
                "Unsupported or non-PQ vault suite \"{suite}\"."
            )));
        }
        let CanonicalValue::Bytes(eph_x25519) = &srec.fields["ephX25519"] else {
            return Err(VaultEnvelopeError("Malformed stanza ephX25519.".into()));
        };
        let CanonicalValue::Bytes(pq_ciphertext) = &srec.fields["pqCiphertext"] else {
            return Err(VaultEnvelopeError("Malformed stanza pqCiphertext.".into()));
        };
        let CanonicalValue::Bytes(wrap_nonce) = &srec.fields["wrapNonce"] else {
            return Err(VaultEnvelopeError("Malformed stanza wrapNonce.".into()));
        };
        let CanonicalValue::Bytes(wrapped_cek) = &srec.fields["wrappedCek"] else {
            return Err(VaultEnvelopeError("Malformed stanza wrappedCek.".into()));
        };
        if eph_x25519.is_empty() || pq_ciphertext.is_empty() {
            return Err(VaultEnvelopeError(
                "Stanza KEM fields must be non-empty.".into(),
            ));
        }
        if wrap_nonce.len() != VAULT_NONCE_BYTES {
            return Err(VaultEnvelopeError(
                "Stanza wrapNonce must be 12 bytes.".into(),
            ));
        }
        if wrapped_cek.len() < VAULT_MIN_WRAPPED_CEK_BYTES {
            return Err(VaultEnvelopeError(
                "Stanza wrappedCek is truncated (expected >= 48 bytes).".into(),
            ));
        }
        stanzas.push(VaultStanza {
            recipient_id: recipient_id.clone(),
            suite: suite.clone(),
            eph_x25519: eph_x25519.clone(),
            pq_ciphertext: pq_ciphertext.clone(),
            wrap_nonce: wrap_nonce.clone(),
            wrapped_cek: wrapped_cek.clone(),
        });
    }

    Ok(VaultEnvelope {
        envelope_id: compute_envelope_id(bytes),
        ciphertext_id: ciphertext_id.clone(),
        commitment,
        stanzas,
    })
}

/// Encodes a `VaultEnvelope` into canonical `csexp1` bytes, sorting stanzas by `recipient_id`.
pub fn encode_vault_envelope(
    ciphertext_id: &str,
    commitment: &[u8; VAULT_COMMITMENT_BYTES],
    stanzas: &[VaultStanza],
) -> Result<(String, Vec<u8>), VaultEnvelopeError> {
    if !is_cipher_id(ciphertext_id) {
        return Err(VaultEnvelopeError(
            "ciphertextId must be cipher1:<64 hex>.".into(),
        ));
    }
    if stanzas.is_empty() || stanzas.len() > MAX_VAULT_STANZAS {
        return Err(VaultEnvelopeError(
            "Vault requires 1..=128 PQ recipients.".into(),
        ));
    }
    let mut sorted: Vec<&VaultStanza> = stanzas.iter().collect();
    sorted.sort_by(|a, b| a.recipient_id.as_bytes().cmp(b.recipient_id.as_bytes()));

    let mut stanza_nodes = Vec::with_capacity(sorted.len());
    let mut seen_recipients = BTreeSet::new();
    for s in sorted {
        if s.suite != VAULT_KEM_SUITE {
            return Err(VaultEnvelopeError(format!(
                "Unsupported or non-PQ vault suite \"{}\".",
                s.suite
            )));
        }
        if !is_vault_key_id(&s.recipient_id) {
            return Err(VaultEnvelopeError(
                "Invalid recipientId (expected vaultkey1:<32 hex>).".into(),
            ));
        }
        if !seen_recipients.insert(s.recipient_id.as_str()) {
            return Err(VaultEnvelopeError(format!(
                "Duplicate recipientId in vault envelope: {}",
                s.recipient_id
            )));
        }
        let mut sf = BTreeMap::new();
        sf.insert(
            "ephX25519".to_owned(),
            CanonicalValue::Bytes(s.eph_x25519.clone()),
        );
        sf.insert(
            "pqCiphertext".to_owned(),
            CanonicalValue::Bytes(s.pq_ciphertext.clone()),
        );
        sf.insert(
            "recipientId".to_owned(),
            CanonicalValue::Str(s.recipient_id.clone()),
        );
        sf.insert("suite".to_owned(), CanonicalValue::Str(s.suite.clone()));
        sf.insert(
            "wrapNonce".to_owned(),
            CanonicalValue::Bytes(s.wrap_nonce.clone()),
        );
        sf.insert(
            "wrappedCek".to_owned(),
            CanonicalValue::Bytes(s.wrapped_cek.clone()),
        );
        stanza_nodes.push(
            c_record(VAULT_STANZA_TAG, sf).map_err(|e| VaultEnvelopeError(e.to_string()))?,
        );
    }

    let mut fields = BTreeMap::new();
    fields.insert(
        "ciphertextId".to_owned(),
        CanonicalValue::Str(ciphertext_id.to_owned()),
    );
    fields.insert(
        "commitment".to_owned(),
        CanonicalValue::Bytes(commitment.to_vec()),
    );
    fields.insert("stanzas".to_owned(), CanonicalValue::List(stanza_nodes));

    let root = c_record(VAULT_ENVELOPE_TAG, fields)
        .map_err(|e| VaultEnvelopeError(e.to_string()))?;
    let bytes = encode_canonical(&root)
        .map_err(|e| VaultEnvelopeError(e.to_string()))?;
    let id = compute_envelope_id(&bytes);
    Ok((id, bytes))
}

/// Validates framing of an `XPV1` STREAM ciphertext blob without needing the secret CEK.
pub fn inspect_ciphertext_blob(bytes: &[u8]) -> Result<CiphertextHeader, VaultEnvelopeError> {
    if bytes.len() < 4 + VAULT_SALT_BYTES {
        return Err(VaultEnvelopeError(
            "Truncated vault ciphertext blob.".into(),
        ));
    }
    if bytes[..4] != CIPHER_MAGIC {
        return Err(VaultEnvelopeError("Invalid vault ciphertext magic.".into()));
    }
    let salt: [u8; VAULT_SALT_BYTES] = bytes[4..36].try_into().unwrap();
    let mut pos = 36usize;
    let mut chunk_count = 0usize;
    let mut plaintext_bytes = 0usize;

    while pos < bytes.len() {
        if pos + 4 > bytes.len() {
            return Err(VaultEnvelopeError("Truncated chunk header.".into()));
        }
        let ct_len = u32::from_be_bytes(bytes[pos..pos + 4].try_into().unwrap()) as usize;
        if ct_len > VAULT_CHUNK_SIZE {
            return Err(VaultEnvelopeError(
                "Vault chunk exceeds maximum STREAM chunk size.".into(),
            ));
        }
        pos += 4;
        if pos + ct_len + VAULT_TAG_BYTES > bytes.len() {
            return Err(VaultEnvelopeError(
                "Truncated chunk ciphertext or tag.".into(),
            ));
        }
        pos += ct_len + VAULT_TAG_BYTES;
        plaintext_bytes = plaintext_bytes.saturating_add(ct_len);
        chunk_count += 1;
    }

    if chunk_count == 0 {
        return Err(VaultEnvelopeError(
            "Vault ciphertext contains no authenticated chunks.".into(),
        ));
    }

    Ok(CiphertextHeader {
        ciphertext_id: compute_ciphertext_id(bytes),
        salt,
        chunk_count,
        plaintext_bytes,
        total_bytes: bytes.len(),
    })
}

/// Parses a `private-cas-manifest@1` canonical manifest referencing only `cipher1:` and `env1:` IDs.
pub fn parse_private_cas_manifest(
    bytes: &[u8],
) -> Result<Vec<PrivateManifestEntry>, VaultEnvelopeError> {
    let root = decode_canonical(bytes).map_err(|e| VaultEnvelopeError(e.to_string()))?;
    let reencoded =
        encode_canonical(&root).map_err(|e| VaultEnvelopeError(e.to_string()))?;
    if reencoded.as_slice() != bytes {
        return Err(VaultEnvelopeError(
            "Private CAS manifest is not in canonical csexp1 form.".into(),
        ));
    }
    let rec = read_canonical_record(&root, Some(VAULT_PRIVATE_MANIFEST_TAG))
        .map_err(|e| VaultEnvelopeError(format!("Invalid private CAS manifest: {e}")))?;
    if rec.fields.len() != 1 || !rec.fields.contains_key("entries") {
        return Err(VaultEnvelopeError(
            "Private CAS manifest must contain only entries.".into(),
        ));
    }
    let CanonicalValue::List(items) = &rec.fields["entries"] else {
        return Err(VaultEnvelopeError(
            "Private CAS manifest entries must be a list.".into(),
        ));
    };
    const REF_FIELDS: [&str; 4] = ["cipherBytes", "ciphertextId", "envelopeId", "scope"];
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let r = read_canonical_record(item, Some(VAULT_PRIVATE_REF_TAG))
            .map_err(|_| VaultEnvelopeError("Malformed private-ref@1 entry.".into()))?;
        if r.fields.len() != REF_FIELDS.len()
            || !REF_FIELDS.iter().all(|k| r.fields.contains_key(*k))
        {
            return Err(VaultEnvelopeError("Malformed private-ref@1 entry.".into()));
        }
        let CanonicalValue::Int(cipher_bytes) = r.fields["cipherBytes"] else {
            return Err(VaultEnvelopeError("Invalid cipherBytes.".into()));
        };
        let CanonicalValue::Str(ciphertext_id) = &r.fields["ciphertextId"] else {
            return Err(VaultEnvelopeError("Invalid ciphertextId.".into()));
        };
        let CanonicalValue::Str(envelope_id) = &r.fields["envelopeId"] else {
            return Err(VaultEnvelopeError("Invalid envelopeId.".into()));
        };
        let CanonicalValue::Str(scope) = &r.fields["scope"] else {
            return Err(VaultEnvelopeError("Invalid scope.".into()));
        };
        if *cipher_bytes < 0 || !is_cipher_id(ciphertext_id) || !is_envelope_id(envelope_id) {
            return Err(VaultEnvelopeError(
                "Private manifest must reference valid cipher1: and env1: hashes only.".into(),
            ));
        }
        out.push(PrivateManifestEntry {
            scope: scope.clone(),
            ciphertext_id: ciphertext_id.clone(),
            envelope_id: envelope_id.clone(),
            cipher_bytes: *cipher_bytes,
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_pq_vault_envelope() {
        let cid = format!("cipher1:{}", "1".repeat(64));
        let commitment = [0x42u8; 32];
        let stanza = VaultStanza {
            recipient_id: format!("vaultkey1:{}", "a".repeat(32)),
            suite: VAULT_KEM_SUITE.into(),
            eph_x25519: vec![0x30, 0x2a, 0x01, 0x02],
            pq_ciphertext: vec![0x99; 1568],
            wrap_nonce: vec![0x11; 12],
            wrapped_cek: vec![0x77; 48],
        };
        let (env_id, bytes) = encode_vault_envelope(&cid, &commitment, &[stanza]).unwrap();
        assert!(is_envelope_id(&env_id));

        let parsed = parse_vault_envelope(&bytes).unwrap();
        assert_eq!(parsed.envelope_id, env_id);
        assert_eq!(parsed.ciphertext_id, cid);
        assert_eq!(parsed.commitment, commitment);
        assert_eq!(parsed.stanzas.len(), 1);
        assert_eq!(parsed.stanzas[0].suite, VAULT_KEM_SUITE);
    }

    #[test]
    fn inspects_xpv1_stream_ciphertext_header() {
        let mut blob = Vec::new();
        blob.extend_from_slice(&CIPHER_MAGIC);
        blob.extend_from_slice(&[0x55u8; 32]);
        // Single 128-byte chunk + 16-byte tag
        blob.extend_from_slice(&128u32.to_be_bytes());
        blob.extend_from_slice(&[0xAAu8; 128]);
        blob.extend_from_slice(&[0xBBu8; 16]);

        let hdr = inspect_ciphertext_blob(&blob).unwrap();
        assert!(is_cipher_id(&hdr.ciphertext_id));
        assert_eq!(hdr.chunk_count, 1);
        assert_eq!(hdr.plaintext_bytes, 128);
        assert_eq!(hdr.total_bytes, blob.len());
    }

    #[test]
    fn rejects_non_pq_suite_and_bad_magic() {
        let cid = format!("cipher1:{}", "1".repeat(64));
        let stanza = VaultStanza {
            recipient_id: format!("vaultkey1:{}", "a".repeat(32)),
            suite: "x25519-only@1".into(),
            eph_x25519: vec![1, 2, 3],
            pq_ciphertext: vec![4, 5, 6],
            wrap_nonce: vec![0; 12],
            wrapped_cek: vec![0; 48],
        };
        assert!(encode_vault_envelope(&cid, &[0u8; 32], &[stanza]).is_err());
        assert!(inspect_ciphertext_blob(b"BAD!0123456789012345678901234567890123456789").is_err());
    }
}
