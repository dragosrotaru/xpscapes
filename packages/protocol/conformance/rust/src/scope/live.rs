//! A current grant and a signed list of permissions put a time
//! limit on accepting new releases. The caller supplies the reader's time.
use super::{
    format_scope_time,
    history::History,
    reader_of, scope_slot, segments,
    walk::{first_choice, invalid, missing},
    Failure, Grant, HeadEntry, Reader, Role, RootRef, ScopeHead, ScopeInput, ScopeWalk, Segment,
};
use crate::release_policy::{policy_id, Checkpoint, OwnerPolicy};
use crate::rotation::{
    decode_resolve, decode_rotation, dedup_needs, follow_policy, pending_change, slot_hash,
    FollowInput, Need, Step, Walk, MAX_CHANGES,
};
use crate::sha256::statement_id;
use std::collections::{BTreeMap, BTreeSet};

const DAY: i64 = 86_400_000;
const SKEW: i64 = 15 * 60_000;

pub(super) fn latest_head_end(now: i64) -> i64 {
    now.saturating_add(30 * DAY + SKEW)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Expiry {
    pub role: Role,
    pub project: String,
    pub branch: String,
    pub root: RootRef,
    pub expired_at: Option<i64>,
    pub checkpoint: Option<Checkpoint>,
}

fn expired(
    walk: &ScopeWalk,
    cp: Option<&Checkpoint>,
    at: Option<i64>,
    code: &'static str,
    reason: String,
    need: Vec<Need>,
) -> Failure {
    let Reader::Scoped(role) = reader_of(&walk.project) else {
        return invalid("D-ROLE", "A grant requires a role project.");
    };
    Failure::CannotVerify {
        code,
        reason,
        need,
        reset: None,
        expiry: Some(Box::new(Expiry {
            role,
            project: walk.project.clone(),
            branch: walk.branch.clone(),
            root: walk.root.clone(),
            expired_at: at,
            checkpoint: cp.cloned(),
        })),
    }
}

/// One vote per owner, based on the first entry that names this position.
/// The record itself must be missing. A non-counting held record is different.
fn missing_vote(
    top: &Step,
    input: &ScopeInput<'_>,
    slot: &str,
    held: &ScopeWalk,
    history: &History,
) -> Option<String> {
    let mut votes = BTreeMap::new();
    for person in &top.policy.content.owners {
        let Some(log) = input.logs.get(person).filter(|log| log.person == *person) else {
            continue;
        };
        if let Some(Some(id)) = first_choice(log, slot, &top.policy) {
            *votes.entry(id).or_insert(0i64) += 1;
        }
    }
    votes.into_iter().find_map(|(id, n)| {
        (n >= top.policy.content.threshold && !held.holds(id) && !history.holds(id))
            .then(|| id.to_owned())
    })
}

fn check_approvals(
    walk: &ScopeWalk,
    top: &Step,
    input: &ScopeInput<'_>,
    history: &History,
) -> Result<(), Failure> {
    let root = &walk.root;
    let owner = slot_hash(
        "policy-rotate",
        &root.project,
        &root.branch,
        &root.chain,
        top.version + 1,
        top.rotation.as_deref(),
    );
    let scope = scope_slot(
        root,
        top.version,
        &walk.project,
        &walk.branch,
        walk.chain.last().map(String::as_str),
    );
    for (slot, label) in [
        (owner, "a change of owners of the root".to_owned()),
        (
            scope,
            format!("a record for {} {}", walk.project, walk.branch),
        ),
    ] {
        if let Some(id) = missing_vote(top, input, &slot, walk, history) {
            let reason = format!("The root owners approved {label} {id} that this reader does not hold. It can end or change the grant. Get it: xpscapes verify --fetch.");
            return Err(missing("D-ANCHORED", reason, vec![Need::Record { id }]));
        }
    }
    Ok(())
}

fn covers<'a>(h: &'a ScopeHead, w: &ScopeWalk) -> Option<&'a HeadEntry> {
    h.entries
        .iter()
        .find(|e| e.project == w.project && e.branch == w.branch)
}

fn in_team(g: &Grant, person: &String) -> bool {
    g.delegate.owners.contains(person)
        || g.rotation
            .as_ref()
            .is_some_and(|b| b.allowed_owners.contains(person))
}

#[derive(Default)]
struct Lists {
    counted: BTreeMap<String, ScopeHead>,
    covering_ids: BTreeSet<String>,
    excluded: bool,
    ended: Option<i64>,
    future: bool,
    missing: BTreeSet<String>,
}

impl Lists {
    fn collect(w: &ScopeWalk, seg: &Segment, input: &ScopeInput<'_>, top: &Step, now: i64) -> Self {
        let mut lists = Self::default();
        let Some(group) = &top.policy.content.head_signers else {
            return lists;
        };
        for result in super::heads::counts(w, input, group) {
            let listed = covers(&result.head, w).is_some();
            lists.record(result, listed, &seg.grant, group.threshold as usize, now);
        }
        lists
    }

    // Root changes concern all scopes. Only an independent group can
    // vouch for the current delegate or extend this scope's deadline.
    fn record(
        &mut self,
        result: super::HeadCount,
        listed: bool,
        grant: &Grant,
        threshold: usize,
        now: i64,
    ) {
        let h = result.head;
        if result.counted.len() < threshold {
            if listed {
                self.missing.extend(result.missing);
            }
            return;
        }
        if h.expires_ms > latest_head_end(now) {
            self.future = true;
            return;
        }
        if listed {
            if result
                .counted
                .iter()
                .filter(|id| !in_team(grant, id))
                .count()
                < threshold
            {
                self.excluded |= h.expires_ms > now;
            } else if h.expires_ms <= now {
                self.ended = Some(self.ended.map_or(h.expires_ms, |t| t.max(h.expires_ms)));
            } else {
                self.covering_ids.insert(h.id.clone());
            }
        }
        if h.expires_ms > now {
            self.counted.insert(h.id.clone(), h);
        }
    }

    fn covering(&self) -> impl Iterator<Item = &ScopeHead> {
        self.covering_ids
            .iter()
            .filter_map(|id| self.counted.get(id))
    }

    fn no_head(&self, w: &ScopeWalk, top: &Step, now: i64, cp: Option<&Checkpoint>) -> Failure {
        let place = format!("{} {}", w.project, w.branch);
        let mut need = vec![Need::Head {
            root: w.root.clone(),
        }];
        let reason = if top.policy.content.head_signers.is_none() {
            need.clear();
            let id = top.rotation.as_deref().unwrap_or("none");
            format!("The change of owners {id} of the root names no head signers. No head can count. Ask the root owners for a change of owners of the root that names head signers.")
        } else if !self.missing.is_empty() {
            need.extend(self.missing.iter().map(|person| Need::Keylog {
                person: person.clone(),
                after: None,
            }));
            let ids = self.missing.iter().cloned().collect::<Vec<_>>().join(", ");
            format!("A head for {place} names head signers whose key logs this reader does not have: {ids}. Get them: xpscapes verify --fetch.")
        } else if let Some(end) = self.ended {
            let date = format_scope_time(end).expect("parsed end date");
            format!("There is no fresh head for {place}. The newest head that you hold ended on {date}. This computer cannot know if the root owners ended the grant since then. Get a new head: xpscapes verify --fetch.")
        } else if self.future {
            let clock = format_scope_time(now).unwrap_or_default();
            format!("A head of the root ends more than 30 days after the time of this computer ({clock}). The clock of this computer or of the head signer is wrong. Check the clock of this computer, then ask the head signer for a new head.")
        } else if self.excluded {
            format!("The head for {place} is signed only by an owner of its delegate. It does not count.")
        } else {
            format!("This reader has no head for {place}. Get one: xpscapes verify --fetch.")
        };
        let expired_at = self.ended.filter(|_| self.missing.is_empty());
        expired(w, cp, expired_at, "D-NO-HEAD", reason, need)
    }
}

pub(super) fn raw_delegate(seg: &Segment, input: &ScopeInput<'_>, cp: Option<&Checkpoint>) -> Walk {
    let content = &seg.grant.delegate;
    let Ok(id) = policy_id(content) else {
        return Walk::Invalid {
            reason: "Invalid first policy.".into(),
        };
    };
    let checkpoint = cp.map(|held| Checkpoint {
        segment: None,
        ..held.clone()
    });
    follow_policy(FollowInput {
        first: &OwnerPolicy {
            id,
            content: content.clone(),
        },
        records: input.records,
        logs: input.logs,
        project: input.project,
        branch: input.branch,
        follow: input.follow,
        trust_follow: None,
        checkpoint: checkpoint.as_ref(),
    })
}

/// Ask for the first missing item, never another copy of a record that
/// cannot change. A followed alternative needs a choice by the reader.
fn tip_needs<'a>(
    w: &'a ScopeWalk,
    x: &ScopeInput<'_>,
    top: &Step,
    tip: &'a str,
    history: &History,
) -> Result<(&'a str, Vec<Need>), Failure> {
    let newer = || {
        (
            tip,
            vec![Need::Head {
                root: w.root.clone(),
            }],
        )
    };
    let mut id = tip;
    for _ in 0..MAX_CHANGES {
        let Some(next) = w.records.get(id) else {
            return Ok(if w.holds(id) || history.holds(id) {
                newer()
            } else {
                (id, vec![Need::Record { id: id.into() }])
            });
        };
        let at = match next.previous.as_deref() {
            None => 0,
            Some(prev) => match w.chain.iter().position(|p| p == prev) {
                Some(index) => index + 1,
                None => {
                    id = prev;
                    continue;
                }
            },
        };
        // A carried record was approved in an older slot. A candidate
        // under today's owners cannot take that position retroactively.
        if next.root_version != top.version
            || w.chain
                .get(at)
                .is_some_and(|id| w.records[id].root_version != top.version)
        {
            return Ok(newer());
        }
        let mut prefix = Vec::new();
        for record in &w.chain[..at] {
            segments::append(&mut prefix, &w.records[record]);
        }
        if !segments::allowed(&prefix, next) {
            return Ok(newer());
        }
        let votes = super::walk::approvals(next, &top.policy, x.logs);
        if votes.count < top.policy.content.threshold {
            return Ok(if votes.can_reach(top.policy.content.threshold) {
                (id, votes.missing)
            } else {
                newer()
            });
        }
        if let Some(chosen) = w.chain.get(at).filter(|p| x.follow.contains(p)) {
            let mut ids = vec![chosen.clone(), next.id.clone()];
            ids.sort();
            let reason = format!("2 records of the root take the same position of {} {}: {}. Choose the one you accept: xpscapes owners follow <id>. Do not trust a release of this scope until then.", w.project, w.branch, ids.join(", "));
            return Err(Failure::Conflict {
                code: "D-CONFLICT",
                reason,
                ids,
            });
        }
        return Ok(newer());
    }
    Ok(newer())
}

fn root_needs(
    w: &ScopeWalk,
    x: &ScopeInput<'_>,
    top: &Step,
    id: &str,
    history: &History,
) -> Result<Vec<Need>, Failure> {
    let Some(version) = w.root_change_version(id) else {
        return Ok(if w.holds(id) || history.holds(id) {
            vec![Need::Head {
                root: w.root.clone(),
            }]
        } else {
            vec![Need::Record { id: id.into() }]
        });
    };
    if version <= top.version {
        if let Some(picked) = w
            .steps
            .iter()
            .find(|st| st.version == version)
            .and_then(|st| st.rotation.as_ref())
        {
            let mut ids = vec![id.to_owned(), picked.clone()];
            ids.sort();
            let reason = format!("The head signer of the root follows the change of owners {id}. You follow {picked}. Ask the root owners for a resolve record, or choose: xpscapes owners follow <id>.");
            return Err(Failure::Conflict {
                code: "D-ROOT",
                reason,
                ids,
            });
        }
        return Ok(vec![Need::Head {
            root: w.root.clone(),
        }]);
    }
    let version = top.version + 1;
    let mut needs = vec![Need::Change { version }];
    let slot = slot_hash(
        "policy-rotate",
        &w.root.project,
        &w.root.branch,
        &w.root.chain,
        version,
        top.rotation.as_deref(),
    );
    for person in &top.policy.content.owners {
        if x.logs
            .get(person)
            .filter(|log| log.person == *person)
            .and_then(|log| first_choice(log, &slot, &top.policy))
            .is_none()
        {
            needs.push(Need::Keylog {
                person: person.clone(),
                after: None,
            });
        }
    }
    // The next change may introduce a new owner. Its missing log is
    // independent of gaps in the current owners' votes.
    for pending in w.root_pending() {
        if let Need::Keylog { person, .. } = pending {
            if needs
                .iter()
                .any(|n| matches!(n, Need::Keylog { person: other, .. } if other == person))
            {
                continue;
            }
        }
        needs.push(pending.clone());
    }
    Ok(needs)
}

/// A head may refer to one particular candidate among several. Keep
/// that candidate's outstanding approvals separate from the others.
#[derive(Default)]
struct DelegateEvidence {
    met: BTreeSet<String>,
    waiting: BTreeMap<String, Vec<Need>>,
    previous: BTreeMap<String, Option<String>>,
}

impl DelegateEvidence {
    fn read(seg: &Segment, input: &ScopeInput<'_>) -> Option<Self> {
        let chain = policy_id(&seg.grant.delegate).ok()?;
        let Walk::Valid { steps, .. } = raw_delegate(seg, input, None) else {
            return None;
        };
        let mut changes = BTreeMap::new();
        let mut resolves = BTreeMap::new();
        for &raw in input.records {
            if let Ok(c) = decode_rotation(raw) {
                if c.project == input.project && c.branch == input.branch && c.chain == chain {
                    changes.insert(statement_id(raw), c);
                }
            } else if let Ok(r) = decode_resolve(raw) {
                if r.project == input.project && r.branch == input.branch && r.chain == chain {
                    resolves.insert(statement_id(raw), r);
                }
            }
        }

        let mut known = Self {
            met: steps.iter().filter_map(|s| s.rotation.clone()).collect(),
            ..Self::default()
        };
        for (id, change) in &changes {
            if known.met.contains(id) {
                continue;
            }
            if let Some(before) = steps
                .iter()
                .find(|s| s.rotation == change.previous_rotation)
            {
                let needs = pending_change(id, before, input.logs, &changes, &resolves);
                if !needs.is_empty() {
                    known.waiting.insert(id.clone(), needs);
                }
            }
            known
                .previous
                .insert(id.clone(), change.previous_rotation.clone());
        }
        Some(known)
    }

    fn needs(&self, w: &ScopeWalk, tip: &str, history: &History) -> Vec<Need> {
        if self.met.contains(tip) {
            return vec![];
        }
        // A later change can depend on an earlier missing or under-approved
        // change. Walk back only to the first position off the approved path.
        let mut id = tip;
        for _ in 0..MAX_CHANGES {
            if let Some(waiting) = self.waiting.get(id) {
                return waiting.clone();
            }
            match self.previous.get(id) {
                Some(Some(parent)) if !self.met.contains(parent) => id = parent,
                None if !w.holds(id) && !history.holds(id) => {
                    return vec![Need::Record { id: id.to_owned() }]
                }
                _ => break,
            }
        }
        vec![Need::Head {
            root: w.root.clone(),
        }]
    }
}

fn head_reason(kind: &str, id: &str, need: &[Need]) -> String {
    let path = if kind == "the record of the grants" {
        "chain"
    } else {
        "walk"
    };
    if matches!(need, [Need::Head { .. }]) {
        format!("A head names {id}, which no fetch can put on the {path} of this reader. Get a newer head: xpscapes verify --fetch.")
    } else if need.iter().all(|item| matches!(item, Need::Keylog { .. })) {
        format!("A head names {kind} {id}. This reader needs a newer key log of {}. Get them: xpscapes verify --fetch.", super::walk::missing_people(need))
    } else {
        format!("A head names {kind} {id}. This reader does not have it on its {path}. Get it: xpscapes verify --fetch.")
    }
}

fn check_lists(
    w: &ScopeWalk,
    input: &ScopeInput<'_>,
    top: &Step,
    lists: &Lists,
    history: &History,
) -> Result<(), Failure> {
    let mut reason = None;
    let mut root_needs_all = Vec::new();
    let mut scope_needs = Vec::new();
    let mut delegates = BTreeMap::new();
    // This map is in head ID order. A conflict takes priority, even if
    // an earlier head already identified something the reader could fetch.
    for (head_id, h) in &lists.counted {
        if let Some(id) = &h.root_top {
            if !w.steps.iter().any(|s| s.rotation.as_ref() == Some(id)) {
                let need = root_needs(w, input, top, id, history)?;
                reason.get_or_insert_with(|| {
                    head_reason("the change of owners of the root", id, &need)
                });
                root_needs_all.extend(need);
                continue;
            }
        }
        if h.root_top != top.rotation || !lists.covering_ids.contains(head_id) {
            continue;
        }
        let Some(entry) = covers(h, w) else { continue };
        let Some(at) = w.chain.iter().position(|id| *id == entry.tip) else {
            let (first, need) = tip_needs(w, input, top, &entry.tip, history)?;
            reason.get_or_insert_with(|| head_reason("the record of the grants", first, &need));
            scope_needs.extend(need);
            continue;
        };
        let Some(id) = &entry.delegate_top else {
            continue;
        };
        let Some(seg) = segments::at(w, at).filter(|_| w.records[&entry.tip].grant.is_some())
        else {
            let need = [Need::Head {
                root: w.root.clone(),
            }];
            reason.get_or_insert_with(|| {
                head_reason("the change of owners of the delegate", id, &need)
            });
            scope_needs.extend(need);
            continue;
        };
        // Only a valid delegate walk can identify a missing change.
        // The release check itself reports unresolved ownership conflicts.
        let Some(walk) = delegates
            .entry(seg.opener.clone())
            .or_insert_with(|| DelegateEvidence::read(&seg, input))
        else {
            continue;
        };
        let need = walk.needs(w, id, history);
        if !need.is_empty() {
            reason.get_or_insert_with(|| {
                head_reason("the change of owners of the delegate", id, &need)
            });
            scope_needs.extend(need);
        }
    }
    if let Some(reason) = reason {
        let mut need = dedup_needs(root_needs_all);
        let mut other = dedup_needs(scope_needs);
        other.retain(|n| !need.contains(n));
        need.extend(other);
        return Err(missing("D-HEAD-NEED", reason, need));
    }
    Ok(())
}

/// Return the exclusive end of permission for a new acceptance in this open
/// segment. Checking a release and its predecessor is a separate operation.
pub(super) fn live_deadline(
    w: &ScopeWalk,
    seg: &Segment,
    input: &ScopeInput<'_>,
    now: i64,
    cp: Option<&Checkpoint>,
    history: &History,
) -> Result<i64, Failure> {
    let end = seg.grant.expires_ms;
    let clock = format_scope_time(now)
        .map_err(|_| missing("D-CLOCK", "Check the clock of this computer.", vec![]))?;
    if end > now.saturating_add(400 * DAY + SKEW) {
        let reason = format!("The grant {} ends more than 400 days after the time of this computer ({clock}). The clock of this computer or of the root owner who wrote it is wrong. Check the clock of this computer, then ask the root owners.", seg.live);
        return Err(missing("D-CLOCK", reason, vec![]));
    }
    if now >= end {
        let date = format_scope_time(end).expect("parsed end date");
        let reason = format!("The grant for {} {} ended on {date}. Get a newer grant from a node and verify it under the root that you pinned: xpscapes verify --fetch. Only the root owners can make one. This check accepts nothing.", w.project, w.branch);
        let need = Need::Grant {
            root: w.root.clone(),
            project: w.project.clone(),
            branch: w.branch.clone(),
            after: w.chain.last().cloned(),
        };
        return Err(expired(w, cp, Some(end), "D-EXPIRED", reason, vec![need]));
    }
    let top = w
        .steps
        .last()
        .ok_or_else(|| invalid("D-ROOT", "Missing root policy."))?;
    check_approvals(w, top, input, history)?;
    let lists = Lists::collect(w, seg, input, top, now);
    let Some(last) = lists.covering().map(|h| h.expires_ms).max() else {
        return Err(lists.no_head(w, top, now, cp));
    };
    check_lists(w, input, top, &lists, history)?;
    Ok(end.min(last))
}

#[cfg(test)]
pub(super) mod tests {
    use super::super::{Bounds, HeadCount, PolicyContent};
    use super::*;

    fn grant() -> Grant {
        Grant {
            delegate: PolicyContent {
                owners: vec!["owner".into()],
                threshold: 1,
                version: None,
                chain: None,
                required_suites: None,
                require_attested: None,
                require_source_tree: None,
                forbid_guardians: None,
                head_signers: None,
            },
            rotation: Some(Bounds {
                min_threshold: 1,
                allowed_owners: vec!["owner".into(), "successor".into()],
            }),
            expires_ms: DAY,
        }
    }

    pub(in crate::scope) fn votes(id: &str, expires_ms: i64, voters: &[&str]) -> HeadCount {
        HeadCount {
            signatures: vec![],
            head: ScopeHead {
                id: id.into(),
                root: RootRef {
                    project: "root".into(),
                    branch: "main".into(),
                    chain: "policy".into(),
                },
                root_top: None,
                entries: vec![],
                expires_ms,
                signers: voters.iter().map(|s| s.to_string()).collect(),
            },
            counted: voters.iter().map(|s| s.to_string()).collect(),
            missing: BTreeSet::new(),
            unsupported: BTreeSet::new(),
        }
    }

    #[test]
    fn an_interested_signer_can_report_root_changes_but_cannot_extend_a_grant() {
        let mut lists = Lists::default();
        for person in ["owner", "successor"] {
            lists.record(votes(person, 30, &[person, "reader"]), true, &grant(), 2, 0);
        }
        lists.record(votes("elsewhere", 40, &["a", "b"]), false, &grant(), 2, 0);
        assert_eq!(lists.counted.len(), 3);
        assert!(lists.covering().next().is_none());
        lists.record(
            votes("independent", 10, &["owner", "a", "b"]),
            true,
            &grant(),
            2,
            0,
        );
        assert_eq!(lists.counted.len(), 4);
        assert_eq!(
            lists.covering().map(|h| h.expires_ms).collect::<Vec<_>>(),
            [10]
        );
    }

    #[test]
    fn a_tip_uses_at_most_sixty_four_lookups_including_the_first_missing_record() {
        let mut w = super::super::walk::tests::open_walk();
        let input = ScopeInput {
            pin: None,
            records: &[],
            heads: &[],
            logs: &BTreeMap::new(),
            project: &w.project,
            branch: &w.branch,
            follow: &[],
        };
        let top = w.steps.last().unwrap();
        let history = History::default();
        let mut tip = "absent".to_owned();
        let mut oldest = String::new();
        for index in 1..=64 {
            let mut r = w.records[&w.chain[0]].clone();
            r.previous = Some(tip);
            r.id = statement_id(format!("off chain {index}").as_bytes());
            tip = r.id.clone();
            if index == 1 {
                oldest = tip.clone();
            }
            w.records.insert(r.id.clone(), r);
            if index == 63 {
                assert_eq!(
                    tip_needs(&w, &input, top, &tip, &history).unwrap(),
                    (
                        "absent",
                        vec![Need::Record {
                            id: "absent".into()
                        }]
                    )
                );
            }
        }
        let (id, needs) = tip_needs(&w, &input, top, &tip, &history).unwrap();
        assert_eq!(id, tip);
        assert_eq!(
            needs,
            [Need::Head {
                root: w.root.clone()
            }]
        );
        assert_eq!(head_reason("the record of the grants", id, &needs),
            format!("A head names {tip}, which no fetch can put on the chain of this reader. Get a newer head: xpscapes verify --fetch."));
        w.records.get_mut(&oldest).unwrap().previous = Some(w.chain[0].clone());
        let (id, needs) = tip_needs(&w, &input, top, &tip, &history).unwrap();
        assert_eq!(id, oldest);
        assert_eq!(
            needs,
            [Need::Keylog {
                person: top.policy.content.owners[0].clone(),
                after: None
            }]
        );
    }

    #[test]
    fn a_head_points_to_the_missing_step_or_log_instead_of_repeating_a_fetch() {
        let mut w = super::super::walk::tests::open_walk();
        let logs = BTreeMap::new();
        let other = b"not a rotation";
        w.remember(statement_id(other));
        let input = ScopeInput {
            pin: None,
            records: &[other],
            heads: &[],
            logs: &logs,
            project: &w.project,
            branch: &w.branch,
            follow: &[],
        };
        let top = w.steps.last().unwrap();
        let owner = &top.policy.content.owners[0];
        let mut record = w.records[&w.chain[0]].clone();
        record.id = "new".into();
        record.previous = Some("missing".into());
        w.records.insert(record.id.clone(), record);
        assert_eq!(
            tip_needs(&w, &input, top, "new", &History::default()).unwrap(),
            (
                "missing",
                vec![Need::Record {
                    id: "missing".into()
                }]
            )
        );
        w.records.get_mut("new").unwrap().previous = Some(w.chain[0].clone());
        assert_eq!(
            tip_needs(&w, &input, top, "new", &History::default())
                .unwrap()
                .1,
            [Need::Keylog {
                person: owner.clone(),
                after: None
            }]
        );
        assert_eq!(
            root_needs(&w, &input, top, &statement_id(other), &History::default()).unwrap(),
            [Need::Head {
                root: w.root.clone()
            }]
        );
        assert_eq!(
            root_needs(&w, &input, top, "missing", &History::default()).unwrap(),
            [Need::Record {
                id: "missing".into()
            }]
        );
    }

    #[test]
    fn unmet_heads_use_first_reason_and_all_distinct_needs_root_first() {
        let w = super::super::walk::tests::open_walk();
        let input = ScopeInput {
            pin: None,
            records: &[],
            heads: &[],
            logs: &BTreeMap::new(),
            project: &w.project,
            branch: &w.branch,
            follow: &[],
        };
        let top = w.steps.last().unwrap();
        let scope = |id: &str, tip: &str| {
            let mut result = votes(id, 30, &["reader"]);
            result.head.entries.push(HeadEntry {
                project: w.project.clone(),
                branch: w.branch.clone(),
                tip: tip.into(),
                delegate_top: None,
            });
            result
        };
        for reverse in [false, true] {
            let mut heads = vec![
                scope("a", "second"),
                scope("b", "first"),
                votes("c", 30, &["reader"]),
                scope("d", "first"),
                scope("e", "z"),
            ];
            heads[2].head.root_top = Some("z".into());
            if reverse {
                heads.reverse();
            }
            let mut lists = Lists::default();
            for head in heads {
                let listed = covers(&head.head, &w).is_some();
                lists.record(head, listed, &grant(), 1, 0);
            }
            let Err(Failure::CannotVerify {
                code: "D-HEAD-NEED",
                reason,
                need,
                ..
            }) = check_lists(&w, &input, top, &lists, &History::default())
            else {
                panic!("expected combined needs")
            };
            assert!(reason.contains("grants second."));
            assert_eq!(
                need,
                ["z", "first", "second"].map(|id| Need::Record { id: id.into() })
            );
        }
    }

    #[test]
    fn another_scope_cannot_block_the_requested_one() {
        let w = super::super::walk::tests::open_walk();
        let input = ScopeInput {
            pin: None,
            records: &[],
            heads: &[],
            logs: &BTreeMap::new(),
            project: &w.project,
            branch: &w.branch,
            follow: &[],
        };
        let mut head = votes("a", 30, &["reader"]);
        head.head.entries = vec![
            HeadEntry {
                project: "registry:elsewhere".into(),
                branch: "main".into(),
                tip: "unavailable".into(),
                delegate_top: None,
            },
            HeadEntry {
                project: w.project.clone(),
                branch: w.branch.clone(),
                tip: w.chain[0].clone(),
                delegate_top: None,
            },
        ];
        let mut lists = Lists::default();
        lists.record(head, true, &grant(), 1, 0);
        assert_eq!(
            check_lists(
                &w,
                &input,
                w.steps.last().unwrap(),
                &lists,
                &History::default()
            ),
            Ok(())
        );
    }

    #[test]
    fn a_new_owners_candidate_cannot_replace_a_carried_position() {
        let mut w = super::super::walk::tests::open_walk();
        let mut step = w.steps[0].clone();
        step.version += 1;
        step.rotation = Some("change".into());
        w.steps.push(step);
        let mut rival = w.records[&w.chain[0]].clone();
        rival.id = "rival".into();
        rival.root_version += 1;
        w.records.insert(rival.id.clone(), rival);
        let input = ScopeInput {
            pin: None,
            logs: &BTreeMap::new(),
            heads: &[],
            records: &[],
            follow: &w.chain,
            project: &w.project,
            branch: &w.branch,
        };
        assert_eq!(
            tip_needs(
                &w,
                &input,
                w.steps.last().unwrap(),
                "rival",
                &History::default()
            )
            .unwrap()
            .1,
            [Need::Head {
                root: w.root.clone()
            }]
        );
    }

    #[test]
    fn every_counted_head_contributes_before_the_storage_limit() {
        let w = super::super::walk::tests::open_walk();
        let input = ScopeInput {
            pin: None,
            logs: &BTreeMap::new(),
            heads: &[],
            records: &[],
            follow: &[],
            project: &w.project,
            branch: &w.branch,
        };
        let mut lists = Lists::default();
        for i in 0..17 {
            let mut h = votes(&format!("head-{i:02}"), 100 - i, &["reader"]);
            h.head.root_top = Some(format!("rotation-{i:02}"));
            lists.record(h, false, &grant(), 1, 0);
        }
        let Err(Failure::CannotVerify {
            code: "D-HEAD-NEED",
            need,
            ..
        }) = check_lists(
            &w,
            &input,
            w.steps.last().unwrap(),
            &lists,
            &History::default(),
        )
        else {
            panic!("missing root changes")
        };
        assert_eq!(need.len(), 17);
        assert_eq!(
            need.last(),
            Some(&Need::Record {
                id: "rotation-16".into()
            })
        );
    }

    #[test]
    fn a_release_already_on_disk_cannot_be_a_missing_change_or_grant() {
        let w = super::super::walk::tests::open_walk();
        let (current, _, id) = super::super::history::tests::release(None, 0);
        let (next, bytes, later_id) = super::super::history::tests::release(Some(&id), 1);
        assert_eq!(current.project, next.project);
        let history = History::read(&current, &id, &[&bytes, b"junk"]);
        let input = ScopeInput {
            pin: None,
            records: &[],
            heads: &[],
            logs: &BTreeMap::new(),
            project: &w.project,
            branch: &w.branch,
            follow: &[],
        };
        let top = w.steps.last().unwrap();
        let delegate = DelegateEvidence::default();
        let newer = [Need::Head {
            root: w.root.clone(),
        }];
        for held in [id, later_id, statement_id(b"junk")] {
            assert!(!w.holds(&held));
            assert_eq!(root_needs(&w, &input, top, &held, &history).unwrap(), newer);
            assert_eq!(
                tip_needs(&w, &input, top, &held, &history).unwrap().1,
                newer
            );
            assert_eq!(delegate.needs(&w, &held, &history), newer);
        }
    }

    #[test]
    fn a_delegate_search_stops_before_requesting_a_link_past_the_bound() {
        let w = super::super::walk::tests::open_walk();
        let mut walk = DelegateEvidence::default();
        for n in 0..MAX_CHANGES {
            walk.previous
                .insert(n.to_string(), Some((n + 1).to_string()));
        }
        let history = History::default();
        assert_eq!(
            walk.needs(&w, "0", &history),
            [Need::Head {
                root: w.root.clone()
            }]
        );
        assert_eq!(
            walk.needs(&w, "1", &history),
            [Need::Record {
                id: MAX_CHANGES.to_string()
            }]
        );
    }

    #[test]
    fn a_held_unusable_delegate_change_needs_a_new_head() {
        let mut w = super::super::walk::tests::open_walk();
        let bad = b"not a change";
        w.remember(statement_id(bad));
        let input = ScopeInput {
            pin: None,
            records: &[bad],
            heads: &[],
            logs: &BTreeMap::new(),
            project: &w.project,
            branch: &w.branch,
            follow: &[],
        };
        let mut walk = DelegateEvidence::read(&w.segments[0], &input).unwrap();
        let need = Need::Keylog {
            person: "owner".into(),
            after: None,
        };
        walk.waiting.insert("pending".into(), vec![need.clone()]);
        walk.previous
            .insert("second".into(), Some("pending".into()));
        assert_eq!(walk.needs(&w, "second", &History::default()), [need]);
        walk.previous.insert("second".into(), Some("first".into()));
        assert_eq!(
            walk.needs(&w, "second", &History::default()),
            [Need::Record { id: "first".into() }]
        );
        walk.met.insert("first".into());
        assert_eq!(
            walk.needs(&w, "second", &History::default()),
            [Need::Head {
                root: w.root.clone()
            }]
        );
        assert_eq!(
            walk.needs(&w, &statement_id(bad), &History::default()),
            [Need::Head {
                root: w.root.clone()
            }]
        );
        assert_eq!(
            walk.needs(&w, "absent", &History::default()),
            [Need::Record {
                id: "absent".into()
            }]
        );
    }

    #[test]
    fn only_authorized_heads_can_report_future_dates_or_expiry() {
        let mut lists = Lists::default();
        let max = 30 * DAY + SKEW;
        lists.record(votes("unsigned", max + 1, &[]), true, &grant(), 1, 0);
        assert!(!lists.future);
        lists.record(votes("last", max, &["a"]), true, &grant(), 1, 0);
        assert_eq!(lists.covering().count(), 1);
        lists.record(votes("future", max + 1, &["owner"]), false, &grant(), 1, 0);
        assert!(lists.future);
        lists.record(votes("other", 0, &["a"]), false, &grant(), 1, 0);
        let mut interested = votes("self", 0, &["owner"]);
        interested.missing.insert("other".into());
        lists.record(interested, true, &grant(), 1, 0);
        assert!(!lists.excluded && lists.missing.is_empty());
        assert_eq!(lists.ended, None);
        for end in [-1, 0, -2] {
            lists.record(votes("expired", end, &["a"]), true, &grant(), 1, 0);
        }
        assert_eq!(lists.ended, Some(0));
        assert_eq!(lists.counted.len(), 1);
    }
}
