//! Apply one approved scope record at a time. Release numbers and record
//! positions are independent. A renewal changes the live grant only.

use super::{Bounds, Grant, ScopeRecord};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClosedBy {
    Grant,
    Revoke,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Segment {
    pub opener: String,
    pub live: String,
    pub grant: Grant,
    pub start: i64,
    pub after: Option<String>,
    /// Inclusive. An end of start - 1 means the owners kept no releases.
    pub end: Option<i64>,
    pub end_id: Option<String>,
    pub closed_by: Option<ClosedBy>,
}

/// The walk has already matched the predecessor and the root version. A
/// revoke cannot open a chain because its predecessor is always present.
pub(super) fn allowed(segments: &[Segment], next: &ScopeRecord) -> bool {
    let Some(last) = segments.last() else {
        return true;
    };
    if last.closed_by == Some(ClosedBy::Revoke) {
        return next.grant.is_some() && next.valid_through.is_none();
    }
    next.valid_through
        .as_ref()
        .is_none_or(|cut| cut.sequence >= last.start)
}

fn widens(old: Option<&Bounds>, new: Option<&Bounds>) -> bool {
    match (old, new) {
        // With no rotation rights, the initial delegate cannot change owners.
        (None, _) => true,
        (Some(_), None) => false,
        (Some(a), Some(b)) => {
            b.min_threshold <= a.min_threshold
                && a.allowed_owners
                    .iter()
                    .all(|id| b.allowed_owners.binary_search(id).is_ok())
        }
    }
}

impl Segment {
    fn renews(&self, grant: &Grant) -> bool {
        self.grant.delegate == grant.delegate
            && widens(self.grant.rotation.as_ref(), grant.rotation.as_ref())
    }

    fn close(&mut self, next: &ScopeRecord) -> (i64, Option<String>) {
        let (end, id) = match &next.valid_through {
            Some(cut) => (cut.sequence, Some(cut.id.clone())),
            None => (self.start - 1, self.after.clone()),
        };
        self.end = Some(end);
        self.end_id.clone_from(&id);
        self.closed_by = Some(if next.grant.is_some() {
            ClosedBy::Grant
        } else {
            ClosedBy::Revoke
        });
        (end + 1, id)
    }
}

/// Append a record after the walk has checked its approvals and allowed it.
pub(super) fn append(segments: &mut Vec<Segment>, next: &ScopeRecord) {
    let (start, after) = match segments.last_mut() {
        None => next
            .valid_through
            .as_ref()
            .map_or((0, None), |cut| (cut.sequence + 1, Some(cut.id.clone()))),
        Some(last) => match last.end {
            Some(end) => (end + 1, last.end_id.clone()),
            None => {
                if let Some(grant) = &next.grant {
                    if next.valid_through.is_none() && last.renews(grant) {
                        last.live.clone_from(&next.id);
                        last.grant.clone_from(grant);
                        return;
                    }
                }
                last.close(next)
            }
        },
    };
    if let Some(grant) = &next.grant {
        segments.push(Segment {
            opener: next.id.clone(),
            live: next.id.clone(),
            grant: grant.clone(),
            start,
            after,
            end: None,
            end_id: None,
            closed_by: None,
        });
    }
}

/// A later renewal or revoke must not change the delegate at an older tip.
pub(super) fn at(walk: &super::ScopeWalk, index: usize) -> Option<Segment> {
    let mut prefix = Vec::new();
    for id in walk.chain.get(..=index)? {
        append(&mut prefix, walk.records.get(id)?);
    }
    prefix.pop()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::release_policy::PolicyContent;
    use crate::scope::{RootRef, Through};

    fn change(id: &str, cut: Option<i64>, grant: Option<Grant>) -> ScopeRecord {
        ScopeRecord {
            id: id.into(),
            root: RootRef {
                project: "xp".into(),
                branch: "main".into(),
                chain: "first".into(),
            },
            root_version: 1,
            project: "software:editor".into(),
            branch: "main".into(),
            previous: None, // The caller checks the predecessor separately.
            valid_through: cut.map(|sequence| Through {
                sequence,
                id: format!("release-{sequence}"),
            }),
            grant,
        }
    }

    fn grant() -> Grant {
        Grant {
            delegate: PolicyContent {
                owners: vec!["a".into(), "b".into()],
                threshold: 2,
                chain: None,
                version: None,
                required_suites: None,
                require_attested: None,
                require_source_tree: None,
                forbid_guardians: None,
                head_signers: None,
            },
            rotation: None,
            expires_ms: 1,
        }
    }

    #[test]
    fn cut_must_fit_the_open_segment_and_regrant_inherits_the_revoke_boundary() {
        let mut history = Vec::new();
        append(&mut history, &change("first", Some(4), Some(grant())));
        assert_eq!(history[0].start, 5);
        assert_eq!(history[0].after.as_deref(), Some("release-4"));
        for candidate in [None, Some(grant())] {
            assert!(!allowed(&history, &change("early", Some(4), candidate)));
        }
        let revoke = change("stop", Some(5), None);
        assert!(allowed(&history, &revoke));
        append(&mut history, &revoke);
        assert_eq!(history[0].closed_by, Some(ClosedBy::Revoke));
        assert!(!allowed(&history, &change("twice", None, None)));
        assert!(!allowed(&history, &change("skip", Some(8), Some(grant()))));
        let next = change("restart", None, Some(grant()));
        assert!(allowed(&history, &next));
        append(&mut history, &next);
        assert_eq!(history[1].opener, "restart");
        assert_eq!(history[1].start, 6);
        assert_eq!(history[1].after.as_deref(), Some("release-5"));
        append(&mut history, &change("cancel", None, None));
        assert_eq!(history[1].end, Some(5));
        assert_eq!(history[1].end_id.as_deref(), Some("release-5"));
    }

    #[test]
    fn a_renewal_compares_the_latest_bounds_and_keeps_the_opener() {
        let mut history = Vec::new();
        let mut active = grant();
        append(&mut history, &change("open", None, Some(active.clone())));
        active.rotation = Some(Bounds {
            min_threshold: 2,
            allowed_owners: active.delegate.owners.clone(),
        });
        append(&mut history, &change("enable", None, Some(active.clone())));
        let mut wider = active.clone();
        let limits = wider.rotation.as_mut().unwrap();
        limits.allowed_owners.push("c".into());
        limits.min_threshold = 1;
        append(&mut history, &change("widen", None, Some(wider.clone())));
        wider.expires_ms = 2;
        append(&mut history, &change("extend", None, Some(wider.clone())));
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].opener, "open");
        assert_eq!(history[0].live, "extend");
        assert_eq!(history[0].grant, wider);
        let mut higher = wider.clone();
        higher.rotation.as_mut().unwrap().min_threshold = 2;
        let mut smaller = wider;
        smaller.rotation.as_mut().unwrap().allowed_owners.pop();
        for narrowed in [higher, smaller, grant()] {
            let mut branch = history.clone();
            append(&mut branch, &change("replace", None, Some(narrowed)));
            assert_eq!(branch.len(), 2);
            assert_eq!(branch[0].closed_by, Some(ClosedBy::Grant));
            assert_eq!(branch[0].end, Some(-1));
            assert_eq!(branch[1].start, 0);
            assert_eq!(branch[1].after, None);
        }
    }

    #[test]
    fn an_explicit_cut_or_a_changed_policy_starts_another_segment() {
        let mut history = Vec::new();
        append(&mut history, &change("one", None, Some(grant())));
        append(&mut history, &change("two", Some(3), Some(grant())));
        let mut different = grant();
        different.delegate.require_attested = Some(true);
        append(&mut history, &change("three", None, Some(different)));
        assert_eq!(history.len(), 3);
        assert_eq!(history[0].end, Some(3));
        assert_eq!(history[1].end, Some(3));
        assert_eq!(history[2].start, 4);
        assert_eq!(history[2].after.as_deref(), Some("release-3"));
    }
}
