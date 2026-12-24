//! A suite name describes a capability. It does not prove possession of a key.
//! Version 1 policies and histories must still use the active list in sshsig.
use crate::sha256::{is_valid_keylog_id, sha256};
use crate::sshsig::{ED25519, MLDSA44_ED25519, SK_ED25519, SK_P256};

pub const WEBAUTHN_SK_P256: &str = "webauthn-sk-ecdsa-sha2-nistp256@openssh.com";
pub const XPS_MLDSA65_ED25519: &str = "xps-mldsa65-ed25519";
pub const XPS_SLHDSA_SHAKE_192S: &str = "xps-slhdsa-shake-192s";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Active,
    Reserved,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Custody {
    Software,
    Passkey,
    Hardware,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Suite {
    pub id: &'static str,
    pub status: Status,
    pub custody: Custody,
    pub pq_level: u8,
    pub lattice_independent: bool,
    pub allows_root_or_role_scope: bool,
}

use Custody::{Hardware, Passkey, Software};
use Status::{Active, Reserved};

const CLASSICAL: Suite = Suite {
    id: ED25519,
    status: Active,
    custody: Software,
    pq_level: 0,
    lattice_independent: false,
    allows_root_or_role_scope: false,
};
const SECURITY_KEY: Suite = Suite {
    id: SK_P256,
    custody: Hardware,
    allows_root_or_role_scope: true,
    ..CLASSICAL
};
const HYBRID: Suite = Suite {
    id: MLDSA44_ED25519,
    pq_level: 2,
    allows_root_or_role_scope: true,
    ..CLASSICAL
};

/// Order on the wire is fixed by the shared suite examples.
pub const REGISTRY: [Suite; 7] = [
    CLASSICAL,
    SECURITY_KEY,
    Suite {
        id: SK_ED25519,
        ..SECURITY_KEY
    },
    HYBRID,
    Suite {
        id: WEBAUTHN_SK_P256,
        status: Reserved,
        custody: Passkey,
        ..CLASSICAL
    },
    Suite {
        id: XPS_MLDSA65_ED25519,
        status: Reserved,
        pq_level: 3,
        ..HYBRID
    },
    Suite {
        id: XPS_SLHDSA_SHAKE_192S,
        status: Reserved,
        pq_level: 3,
        lattice_independent: true,
        ..HYBRID
    },
];

impl Suite {
    pub fn is_hardware(self) -> bool {
        self.custody == Hardware
    }
    pub fn is_passkey(self) -> bool {
        self.custody == Passkey
    }
    pub fn requires_application(self) -> bool {
        self.custody != Software
    }
    pub fn allows_recovery(self) -> bool {
        !self.is_passkey()
    }
    pub fn allows_policy_rotation(self) -> bool {
        !self.is_passkey()
    }
    pub fn allows_anchors(self) -> bool {
        !self.is_passkey()
    }
    pub fn allows_agent(self) -> bool {
        self.custody == Software
    }
    pub fn is_co_sign_pq(self) -> bool {
        self.pq_level != 0
    }

    /// The caller supplies the result of attestation verification, never a
    /// claim read from a device. A passkey cannot gain hardware privileges.
    pub fn custody_tier(self, verified_attestation: bool) -> u8 {
        match self.custody {
            Software => 0,
            Passkey => 1,
            Hardware => {
                if verified_attestation {
                    3
                } else {
                    2
                }
            }
        }
    }
}

/// Classify a bare ID or the first field of a single public key line.
/// Parsing the key bytes and checking the signature are separate operations.
pub fn suite_info(line: &str) -> Option<Suite> {
    let name = match line.split_once([' ', '\t']) {
        None => line,
        Some((name, body)) => {
            let body = body
                .strip_suffix("\r\n")
                .or_else(|| body.strip_suffix('\n'))
                .unwrap_or(body);
            if body.contains(['\r', '\n']) {
                return None;
            }
            let ch = body.trim_start_matches([' ', '\t']).chars().next()?;
            // Match ECMAScript whitespace, including BOM but excluding NEL.
            if ch <= ' '
                || ch == '\u{7f}'
                || ch == '\u{feff}'
                || (ch.is_whitespace() && ch != '\u{85}')
            {
                return None;
            }
            name
        }
    };
    REGISTRY.into_iter().find(|info| info.id == name)
}

pub fn has_hardware(keys: &[String]) -> bool {
    keys.iter()
        .any(|line| suite_info(line).is_some_and(Suite::is_hardware))
}

pub fn has_post_quantum(keys: &[String]) -> bool {
    keys.iter()
        .any(|line| suite_info(line).is_some_and(Suite::is_co_sign_pq))
}

/// A separate policy check determines whether this suite is allowed for the act.
pub fn meets_human_custody(devices: &[String], signer: &str) -> bool {
    suite_info(signer).is_some_and(|info| info.is_hardware() || !has_hardware(devices))
}

pub fn challenge_bytes(previous: Option<&str>) -> Result<Vec<u8>, &'static str> {
    let label = match previous {
        None => "inception",
        Some(id) if is_valid_keylog_id(id) => id,
        _ => return Err("The previous key log entry ID must be null or a valid keylog1 ID."),
    };
    Ok([b"xpscapes-attest-v1\0".as_slice(), label.as_bytes()].concat())
}

pub fn attestation_challenge(previous: Option<&str>) -> Result<[u8; 32], &'static str> {
    Ok(sha256(&challenge_bytes(previous)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_does_not_expand_the_active_key_types() {
        let mut active: Vec<_> = REGISTRY
            .iter()
            .filter(|s| s.status == Active)
            .map(|s| s.id)
            .collect();
        let mut permitted = crate::sshsig::KEY_TYPES;
        active.sort_unstable();
        permitted.sort_unstable();
        assert_eq!(active, permitted);
    }

    #[test]
    fn classification_does_not_upgrade_a_passkey_or_a_prefix() {
        let devices = vec![SK_P256.to_owned()];
        assert!(!meets_human_custody(&devices, WEBAUTHN_SK_P256));
        assert!(!meets_human_custody(&devices, "sk-unknown"));
        assert!(!meets_human_custody(&[], "sk-unknown"));
        assert!(meets_human_custody(&devices, SK_ED25519));
        assert_eq!(suite_info(WEBAUTHN_SK_P256).unwrap().custody_tier(true), 1);
    }
}
