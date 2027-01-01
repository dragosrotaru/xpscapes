//! Follow grants at one exact place. A walk establishes the approved chain.
//! Checking a particular release and its end date is a separate step.
use super::{
    decode_grant, decode_revoke, reader_of, segments, Bootstrap, Reader, RootRef, ScopeRecord,
    Segment,
};
use crate::release_policy::{LogState, OwnerPolicy, ReleaseSignature};
use crate::rotation::{
    decode_rotation, dedup_needs, follow_policy, FollowInput, Need, Step, Walk, MAX_CHANGES,
    MAX_RECORDS,
};
use crate::sha256::statement_id;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

pub const MAX_HEADS: usize = 64;

#[derive(Clone, Copy)]
pub struct HeadFile<'a> {
    pub bytes: &'a [u8],
    pub signatures: &'a [ReleaseSignature],
}

#[derive(Clone, Copy)]
pub struct ScopeInput<'a> {
    pub pin: Option<&'a Bootstrap>,
    pub records: &'a [&'a [u8]],
    pub heads: &'a [HeadFile<'a>],
    pub logs: &'a BTreeMap<String, LogState>,
    pub project: &'a str,
    pub branch: &'a str,
    pub follow: &'a [String],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Failure {
    Invalid {
        code: &'static str,
        reason: String,
        /// Absent, clear the position, or roll back to a specific release.
        reset: Option<Option<Box<crate::release_policy::Checkpoint>>>,
    },
    CannotVerify {
        code: &'static str,
        reason: String,
        need: Vec<Need>,
        expiry: Option<Box<super::Expiry>>,
        reset: Option<Option<Box<crate::release_policy::Checkpoint>>>,
    },
    Conflict {
        code: &'static str,
        reason: String,
        ids: Vec<String>,
    },
}

#[derive(Debug)]
struct RootChange {
    version: i64,
    carried: Vec<crate::rotation::CarryDelegation>,
}

// A single head may cover many places. Index the bounded input once so
// reading another place cannot reverify all the root owners' signatures.
#[derive(Debug, Default)]
struct RootIndex {
    // The next root change may already be waiting for specific approvals.
    // These needs are independent of the advice for one project's grants.
    pending: Vec<Need>,
    // Keep even malformed or unrelated input IDs. Getting the same bytes
    // again cannot resolve a request for a different kind of record.
    held: BTreeSet<String>,
    records: BTreeMap<String, ScopeRecord>,
    changes: BTreeMap<String, RootChange>,
}

impl RootIndex {
    fn read(input: &ScopeInput<'_>, root: &RootRef) -> Self {
        let mut index = Self::default();
        for &raw in input.records {
            let id = statement_id(raw);
            if !index.held.insert(id.clone()) {
                continue;
            }
            if let Ok(record) = decode_grant(raw).or_else(|_| decode_revoke(raw)) {
                if record.root == *root {
                    index.records.insert(id, record);
                }
            } else if let Ok(change) = decode_rotation(raw) {
                if change.project == root.project
                    && change.branch == root.branch
                    && change.chain == root.chain
                {
                    // An unapproved rival can still explain a divergent head.
                    index.changes.insert(
                        id,
                        RootChange {
                            version: change.version,
                            carried: change.carry_delegations,
                        },
                    );
                }
            }
        }
        index
    }
}

#[derive(Debug)]
pub struct ScopeWalk {
    pub root: RootRef,
    pub project: String,
    pub branch: String,
    pub steps: Vec<Step>,
    pub records: BTreeMap<String, ScopeRecord>,
    /// Current-version candidates retained after applying the limit.
    pub kept: BTreeSet<String>,
    index: Arc<RootIndex>,
    pub(super) heads: Vec<super::heads::PooledHead>,
    pub chain: Vec<String>,
    pub segments: Vec<Segment>,
    pub dropped: BTreeMap<String, String>,
    pub last_omission: Option<String>,
    pub ended: Option<String>,
    pub pending: Vec<Need>,
}

pub(super) fn invalid(code: &'static str, reason: impl Into<String>) -> Failure {
    Failure::Invalid {
        code,
        reason: reason.into(),
        reset: None,
    }
}

pub(super) fn missing(code: &'static str, reason: impl Into<String>, need: Vec<Need>) -> Failure {
    Failure::CannotVerify {
        code,
        reason: reason.into(),
        need,
        expiry: None,
        reset: None,
    }
}

pub(super) fn missing_people(need: &[Need]) -> String {
    need.iter()
        .filter_map(|item| match item {
            Need::Keylog { person, .. } => Some(person.as_str()),
            _ => None,
        })
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>()
        .join(", ")
}

fn limit(what: String) -> Failure {
    missing("D-LIMIT", format!("The reader got more than {what}. This is the limit. Remove the files that do not belong."), vec![])
}

fn root_steps(input: &ScopeInput<'_>, pin: &Bootstrap) -> Result<(Vec<Step>, Vec<Need>), Failure> {
    match follow_policy(FollowInput {
        first: &pin.first,
        project: &pin.project,
        branch: &pin.branch,
        records: input.records,
        logs: input.logs,
        follow: input.follow,
        trust_follow: None,
        checkpoint: None,
    }) {
        Walk::Valid { steps, pending, .. } => Ok((steps, pending)),
        Walk::CannotVerify { reason, need, .. } => {
            Err(missing("D-ROOT", format!("The root: {reason}"), need))
        }
        Walk::Invalid { reason } => Err(invalid("D-ROOT", format!("The root: {reason}"))),
        Walk::Conflict { reason, ids, .. } => Err(Failure::Conflict {
            code: "D-ROOT",
            reason: format!("The root: {reason}"),
            ids,
        }),
    }
}

/// The first entry that mentions this position settles the owner's choice.
/// Two items in that entry mean no approval, even if a later entry picks one.
/// A forbidden guardian history is also a settled non-vote. A newer log
/// cannot remove that history, so asking for another copy would not help.
pub(super) fn first_choice<'a>(
    log: &'a LogState,
    slot: &str,
    policy: &OwnerPolicy,
) -> Option<Option<&'a str>> {
    if policy.content.forbid_guardians != Some(false) && log.has_guardian_history() {
        return Some(None);
    }
    for entry in &log.entries {
        let mut items = entry
            .entry
            .anchors
            .iter()
            .flatten()
            .filter(|a| a.slot == slot);
        if let Some(first) = items.next() {
            return Some(items.next().is_none().then_some(first.id.as_str()));
        }
    }
    None
}

#[derive(Default)]
pub(super) struct Votes {
    pub count: i64,
    pub missing: Vec<Need>,
}

impl Votes {
    /// Only owners with no settled choice can still approve this record.
    pub(super) fn can_reach(&self, threshold: i64) -> bool {
        self.count + self.missing.len() as i64 >= threshold
    }
}

pub(super) fn approvals(
    record: &ScopeRecord,
    policy: &OwnerPolicy,
    logs: &BTreeMap<String, LogState>,
) -> Votes {
    let slot = record.slot();
    let mut votes = Votes::default();
    for person in &policy.content.owners {
        let log = logs.get(person).filter(|log| log.person == *person);
        match log.and_then(|l| first_choice(l, &slot, policy)) {
            Some(Some(id)) if id == record.id => votes.count += 1,
            None => votes.missing.push(Need::Keylog {
                person: person.clone(),
                after: None,
            }),
            _ => {}
        }
    }
    votes
}

/// A retired owner cannot exhaust the current owners' budget. Below the
/// latest version only the explicitly carried path matters. Above it there
/// is no policy yet with which to count a vote.
fn keep_top(
    records: &BTreeMap<String, ScopeRecord>,
    votes: &BTreeMap<String, Votes>,
    version: i64,
    project: &str,
    branch: &str,
    pending: &[Need],
) -> Result<BTreeSet<String>, Failure> {
    let mut kept: BTreeSet<_> = records
        .values()
        .filter(|r| r.root_version == version)
        .map(|r| r.id.clone())
        .collect();
    if kept.len() > MAX_CHANGES {
        kept.retain(|id| votes.get(id).is_some_and(|v| v.count > 0));
    }
    if kept.len() > MAX_CHANGES {
        // An old copy may still count records from a retired owner.
        // Keep the pending requests in order before asking for the next change.
        let mut need = pending.to_vec();
        let next = Need::Change {
            version: version + 1,
        };
        if !need.contains(&next) {
            need.push(next);
        }
        return Err(missing("D-LIMIT", format!(
            "The root owners approved more than {MAX_CHANGES} records of {project} {branch} in one version of the root. If this reader holds an old copy of the root, get its newer changes: xpscapes verify --fetch. Else tell the root owners: only a change of owners of the root can move past this."
        ), need));
    }
    Ok(kept)
}

pub(super) fn missing_approvals(
    w: &ScopeWalk,
    r: &ScopeRecord,
    logs: &BTreeMap<String, LogState>,
) -> Vec<Need> {
    let Some(step) = w.steps.iter().find(|step| step.version == r.root_version) else {
        return vec![];
    };
    let votes = approvals(r, &step.policy, logs);
    let threshold = step.policy.content.threshold;
    if votes.count < threshold && votes.can_reach(threshold) {
        votes.missing
    } else {
        vec![]
    }
}

impl ScopeWalk {
    pub(super) fn root_needs(&self, next_version: i64) -> Vec<Need> {
        if self.index.pending.is_empty() {
            vec![Need::Change {
                version: next_version,
            }]
        } else {
            self.index.pending.clone()
        }
    }

    pub(super) fn root_pending(&self) -> &[Need] {
        &self.index.pending
    }

    /// A grant can be present but unusable with the current owner logs.
    /// Include records set aside by the limit, before filtering by approvals.
    pub(super) fn first_grant_needs(&self, logs: &BTreeMap<String, LogState>) -> Vec<Need> {
        let top = self.steps.last().expect("a verified first policy");
        let mut more = Vec::new();
        for record in self.records.values() {
            if record.root_version > top.version {
                more.push(Need::Change {
                    version: top.version + 1,
                });
            } else if record.root_version == top.version
                && record.previous.as_ref() == self.chain.last()
            {
                let votes = approvals(record, &top.policy, logs);
                if votes.count < top.policy.content.threshold {
                    more.extend(votes.missing);
                }
            }
        }
        let mut need = vec![Need::Grant {
            root: self.root.clone(),
            project: self.project.clone(),
            branch: self.branch.clone(),
            after: None,
        }];
        need.extend(dedup_needs(more));
        need
    }

    pub(super) fn record_ids(&self) -> &BTreeSet<String> {
        &self.index.held
    }

    pub(super) fn holds(&self, id: &str) -> bool {
        self.records.contains_key(id) || self.index.held.contains(id)
    }

    pub(super) fn root_change_version(&self, id: &str) -> Option<i64> {
        self.index.changes.get(id).map(|change| change.version)
    }

    /// The tip must be a held record for this exact place under our root.
    pub(super) fn lists(&self, entry: &super::HeadEntry) -> bool {
        self.index
            .records
            .get(&entry.tip)
            .is_some_and(|r| r.project == entry.project && r.branch == entry.branch)
    }

    pub(super) fn other_place(&self, input: ScopeInput<'_>) -> Result<Self, Failure> {
        let start = start_place(
            input,
            self.root.clone(),
            self.steps.clone(),
            Arc::clone(&self.index),
        );
        walk_place(input, start)
    }

    #[cfg(test)]
    pub(super) fn remember(&mut self, id: String) {
        Arc::get_mut(&mut self.index)
            .expect("unique test walk")
            .held
            .insert(id);
    }

    fn push(&mut self, id: &str) {
        segments::append(&mut self.segments, &self.records[id]);
        self.chain.push(id.to_owned());
    }

    fn carry(
        &mut self,
        index: usize,
        change: &str,
        tip: Option<&str>,
        votes: &BTreeMap<String, Votes>,
    ) -> Result<(), Failure> {
        let version = self.steps[index].version;
        let Some(tip) = tip else {
            self.last_omission = Some(change.to_owned());
            for r in self.records.values().filter(|r| r.root_version <= version) {
                self.dropped.insert(r.id.clone(), change.to_owned());
            }
            self.chain.clear();
            self.segments.clear();
            self.ended = None;
            return Ok(());
        };
        // Trace the signed tip back before appending anything. A carried record
        // must connect to the previous carried tip, even across multiple changes.
        let mut path = Vec::new();
        let mut cursor = Some(tip);
        while cursor != self.chain.last().map(String::as_str) {
            let Some(id) = cursor else {
                self.ended = Some(change.to_owned());
                return Ok(());
            };
            if path.len() >= MAX_CHANGES {
                self.ended = Some(change.to_owned());
                return Ok(());
            }
            let Some(r) = self.records.get(id) else {
                if self.holds(id) {
                    self.ended = Some(change.to_owned());
                    return Ok(());
                }
                return Err(missing("D-CARRY-NEED", format!("The change {change} of the root carries {tip}. This reader does not hold {id}."), vec![Need::Record { id: id.to_owned() }]));
            };
            if r.root_version != version {
                self.ended = Some(change.to_owned());
                return Ok(());
            }
            path.push(r.id.clone());
            cursor = r.previous.as_deref();
        }
        let threshold = self.steps[index].policy.content.threshold;
        for id in path.into_iter().rev() {
            if !segments::allowed(&self.segments, &self.records[&id]) {
                self.ended = Some(change.to_owned());
                break;
            }
            let v = &votes[&id];
            if v.count < threshold {
                if !v.can_reach(threshold) {
                    self.ended = Some(change.to_owned());
                    break;
                }
                return Err(missing("D-CARRY-NEED", format!("{} of {threshold} owners of the root approved {id}. This reader needs a newer key log of {}. Get them: xpscapes verify --fetch.", v.count, missing_people(&v.missing)), v.missing.clone()));
            }
            self.push(&id);
        }
        Ok(())
    }

    /// A root change without this place ends the old history. Start at the
    /// last such change. It drops every record up to the outgoing version,
    /// even one that a previous change already dropped.
    fn apply_carries(
        &mut self,
        entries: &[(&str, Option<&str>)],
        votes: &BTreeMap<String, Votes>,
    ) -> Result<(), Failure> {
        let start = entries
            .iter()
            .rposition(|(_, tip)| tip.is_none())
            .unwrap_or(0);
        for (index, &(change, tip)) in entries.iter().enumerate().skip(start) {
            self.carry(index, change, tip, votes)?;
            if self.ended.is_some() {
                break;
            }
        }
        Ok(())
    }

    fn extend_top(
        &mut self,
        follow: &[String],
        votes: &BTreeMap<String, Votes>,
    ) -> Result<(), Failure> {
        let top = self.steps.last().expect("a verified first policy");
        let version = top.version;
        let threshold = top.policy.content.threshold;
        loop {
            let mut valid = Vec::new();
            for r in self.records.values() {
                if !self.kept.contains(&r.id)
                    || r.previous.as_ref() != self.chain.last()
                    || !segments::allowed(&self.segments, r)
                {
                    continue;
                }
                let v = &votes[&r.id];
                if v.count >= threshold {
                    valid.push(r.id.clone())
                } else {
                    self.pending.extend_from_slice(&v.missing)
                }
            }
            match valid.as_slice() {
                [] => break,
                [one] => self.push(one),
                _ => {
                    let mut choices = valid.iter().filter(|id| follow.contains(id));
                    if let (Some(id), None) = (choices.next(), choices.next()) {
                        self.push(id);
                    } else {
                        let reason = format!("{} records of the root take the same position of {} {}: {}. Choose the one you accept: xpscapes owners follow <id>. Do not trust a release of this scope until then.", valid.len(), self.project, self.branch, valid.join(", "));
                        return Err(Failure::Conflict {
                            code: "D-CONFLICT",
                            reason,
                            ids: valid,
                        });
                    }
                }
            }
        }
        if self.records.values().any(|r| r.root_version > version) {
            self.pending.push(Need::Change {
                version: version + 1,
            })
        }
        Ok(())
    }
}

pub fn follow_scope(input: ScopeInput<'_>) -> Result<ScopeWalk, Failure> {
    let project = input.project;
    match reader_of(project) {
        Reader::Plain => return Err(invalid("D-ROLE", format!("The project {project} has no role. Only software:<name> and registry:<name> have grants."))),
        Reader::Bad => return Err(invalid("D-ROLE", format!("The project {project} has a role prefix but not a valid name. A name has 1 to 64 of a-z, 0-9, '.', '_' and '-'."))),
        Reader::Scoped(_) => {}
    }
    walk_place(input, holder_root(input)?)
}

// A failed scope still leaves its holder able to count heads under the
// verified root. With an empty chain, every tip of this place is unmet.
// This starting state alone must never authorize a release.
pub(super) fn holder_root(input: ScopeInput<'_>) -> Result<ScopeWalk, Failure> {
    let project = input.project;
    let pin = input.pin.ok_or_else(|| missing("D-NO-ROOT", format!("This program holds no root for {project}. Use a build of the program that holds the root."), vec![]))?;
    if reader_of(&pin.project) != Reader::Plain {
        return Err(invalid(
            "D-ROLE",
            "The root cannot be a project with a role.",
        ));
    }
    if input.records.len() > MAX_RECORDS {
        return Err(limit(format!("{MAX_RECORDS} records")));
    }
    if input.heads.len() > MAX_HEADS {
        return Err(limit(format!("{MAX_HEADS} heads")));
    }
    let (steps, pending) = root_steps(&input, pin)?;
    let root = RootRef {
        project: pin.project.clone(),
        branch: pin.branch.clone(),
        chain: pin.first.id.clone(),
    };
    let mut index = RootIndex::read(&input, &root);
    index.pending = pending;
    Ok(start_place(input, root, steps, Arc::new(index)))
}

fn start_place(
    input: ScopeInput<'_>,
    root: RootRef,
    steps: Vec<Step>,
    index: Arc<RootIndex>,
) -> ScopeWalk {
    let heads = super::heads::pool(input.heads, &root);
    ScopeWalk {
        root,
        project: input.project.to_owned(),
        branch: input.branch.to_owned(),
        steps,
        records: BTreeMap::new(),
        kept: BTreeSet::new(),
        index,
        heads,
        chain: vec![],
        segments: vec![],
        dropped: BTreeMap::new(),
        last_omission: None,
        ended: None,
        pending: vec![],
    }
}

fn walk_place(input: ScopeInput<'_>, mut walk: ScopeWalk) -> Result<ScopeWalk, Failure> {
    let project = input.project;
    let branch = input.branch;
    let index = Arc::clone(&walk.index);
    let steps = &walk.steps;
    let records: BTreeMap<_, _> = index
        .records
        .iter()
        .filter(|(_, r)| r.project == project && r.branch == branch)
        .map(|(id, r)| (id.clone(), r.clone()))
        .collect();
    let votes: BTreeMap<_, _> = records
        .values()
        .filter_map(|r| {
            let policy = &steps.get(r.root_version as usize - 1)?.policy;
            Some((r.id.clone(), approvals(r, policy, input.logs)))
        })
        .collect();
    let top = steps.last().expect("a verified first policy");
    let kept = keep_top(
        &records,
        &votes,
        top.version,
        project,
        branch,
        &index.pending,
    )?;
    walk.records = records;
    walk.kept = kept;
    let mut carries = Vec::new();
    for step in walk.steps.iter().skip(1) {
        let id = step
            .rotation
            .clone()
            .ok_or_else(|| invalid("D-ROOT", "The root change is missing."))?;
        let (id, change) = index.changes.get_key_value(&id).ok_or_else(|| {
            missing(
                "D-CARRY-NEED",
                format!("This reader does not hold {id}."),
                vec![Need::Record { id: id.clone() }],
            )
        })?;
        let tip = change
            .carried
            .iter()
            .find(|c| c.project == project && c.branch == branch)
            .map(|c| c.tip.as_str());
        carries.push((id.as_str(), tip));
    }
    walk.apply_carries(&carries, &votes)?;
    if walk.ended.is_none() {
        walk.extend_top(input.follow, &votes)?;
        walk.pending = dedup_needs(walk.pending);
    }
    Ok(walk)
}
#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::csexp1::CanonicalValue as Value;
    use crate::scope::tests::{bytes, record};

    fn act(version: i64, previous: Option<&str>) -> ScopeRecord {
        let mut fields = record(true);
        fields.insert("rootVersion", Value::Int(version));
        fields.insert(
            "previous",
            previous.map_or(Value::Null, |p| Value::Str(p.into())),
        );
        decode_grant(&bytes(fields)).unwrap()
    }

    fn test_walk(records: &[&ScopeRecord], versions: i64) -> ScopeWalk {
        let first = records[0];
        ScopeWalk {
            root: first.root.clone(),
            project: first.project.clone(),
            branch: first.branch.clone(),
            steps: (1..=versions)
                .map(|version| Step {
                    version,
                    policy: OwnerPolicy {
                        id: first.root.chain.clone(),
                        content: first.grant.as_ref().unwrap().delegate.clone(),
                    },
                    rotation: None,
                    cut: None,
                    warnings: vec![],
                })
                .collect(),
            records: records
                .iter()
                .copied()
                .cloned()
                .map(|r| (r.id.clone(), r))
                .collect(),
            kept: records
                .iter()
                .filter(|r| r.root_version == versions)
                .map(|r| r.id.clone())
                .collect(),
            index: Arc::new(RootIndex {
                records: records
                    .iter()
                    .map(|r| (r.id.clone(), (*r).clone()))
                    .collect(),
                ..RootIndex::default()
            }),
            heads: vec![],
            chain: vec![],
            segments: vec![],
            dropped: BTreeMap::new(),
            last_omission: None,
            ended: None,
            pending: vec![],
        }
    }

    pub(in crate::scope) fn open_walk() -> ScopeWalk {
        let first = act(1, None);
        let mut w = test_walk(&[&first], 1);
        w.push(&first.id);
        w
    }

    #[test]
    fn missing_grant_asks_once_for_the_next_change_and_each_missing_owner_log() {
        let first = act(1, None);
        let future = act(2, None);
        let later = act(3, None);
        let mut w = test_walk(&[&first, &future, &later], 1);
        w.kept.clear();
        let mut expected = vec![
            Need::Grant {
                root: w.root.clone(),
                project: w.project.clone(),
                branch: w.branch.clone(),
                after: None,
            },
            Need::Change { version: 2 },
        ];
        let owners = &w.steps[0].policy.content.owners;
        assert!(!owners.is_empty());
        expected.extend(owners.iter().map(|person| Need::Keylog {
            person: person.clone(),
            after: None,
        }));
        assert_eq!(w.first_grant_needs(&BTreeMap::new()), expected);
        assert!(w.pending.is_empty());
    }

    pub(in crate::scope) fn grant_ahead_of_root(pending: Vec<Need>) -> (ScopeWalk, String) {
        let grant = act(3, None);
        let mut w = test_walk(&[&grant], 1);
        Arc::get_mut(&mut w.index).unwrap().pending = pending;
        (w, grant.id)
    }

    #[test]
    fn two_places_share_the_root_but_only_see_their_own_grants() {
        let first = bytes(record(true));
        let mut other = record(true);
        other.insert("branch", Value::Str("second".into()));
        let second = bytes(other);
        let raw = [
            first.as_slice(),
            second.as_slice(),
            second.as_slice(),
            b"junk",
        ];
        let template = open_walk();
        let input = ScopeInput {
            pin: None,
            project: &template.project,
            branch: &template.branch,
            logs: &BTreeMap::new(),
            records: &raw,
            heads: &[],
            follow: &[],
        };
        let index = Arc::new(RootIndex::read(&input, &template.root));
        assert_eq!(index.held.len(), 3);
        assert_eq!(index.records.len(), 2);
        let start = start_place(input, template.root.clone(), template.steps.clone(), index);
        let a = walk_place(input, start).unwrap();
        let b = a
            .other_place(ScopeInput {
                branch: "second",
                ..input
            })
            .unwrap();
        assert!(Arc::ptr_eq(&a.index, &b.index));
        for (view, own, foreign) in [(&a, &first, &second), (&b, &second, &first)] {
            assert!(view.records.contains_key(&statement_id(own)));
            assert!(!view.records.contains_key(&statement_id(foreign)));
            assert!(view.holds(&statement_id(foreign)));
            assert!(view.holds(&statement_id(b"junk")));
            assert!(view.chain.is_empty());
        }
    }

    #[test]
    fn a_held_change_is_indexed_only_for_its_own_root_even_before_approval() {
        use crate::codec::parse_json;
        use crate::sha256::from_hex;
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/protocol/test-vectors/policy-rotation-v1.json");
        let doc = parse_json(&std::fs::read_to_string(path).unwrap()).unwrap();
        let (raw, change) = doc
            .get("records")
            .unwrap()
            .as_object()
            .unwrap()
            .iter()
            .find_map(|(_, row)| {
                let raw = from_hex(row.get("bytes")?.as_str()?).ok()?;
                let change = decode_rotation(&raw).ok()?;
                Some((raw, change))
            })
            .unwrap();
        let root = RootRef {
            project: change.project,
            branch: change.branch,
            chain: change.chain,
        };
        let id = statement_id(&raw);
        let input = ScopeInput {
            pin: None,
            project: "software:xp-cli",
            branch: "main",
            logs: &BTreeMap::new(),
            records: &[&raw, &raw],
            heads: &[],
            follow: &[],
        };
        let same = RootIndex::read(&input, &root);
        assert_eq!(same.held.len(), 1);
        assert_eq!(same.changes[&id].version, change.version);
        for other in [
            RootRef {
                project: format!("{}-else", root.project),
                ..root.clone()
            },
            RootRef {
                branch: format!("{}-else", root.branch),
                ..root.clone()
            },
            RootRef {
                chain: crate::sha256::policy_id_from_bytes(b"another root"),
                ..root
            },
        ] {
            let index = RootIndex::read(&input, &other);
            assert!(index.held.contains(&id));
            assert!(index.changes.is_empty());
        }
    }

    fn approvals_for_all(walk: &ScopeWalk) -> BTreeMap<String, Votes> {
        walk.records
            .keys()
            .map(|id| {
                (
                    id.clone(),
                    Votes {
                        count: 1,
                        missing: vec![],
                    },
                )
            })
            .collect()
    }

    #[test]
    fn over_budget_records_do_not_remove_pending_grants_in_another_version() {
        let first = act(1, None);
        let mut records = BTreeMap::from([(first.id.clone(), first.clone())]);
        for i in 0..=MAX_CHANGES {
            let row = act(2, Some(&statement_id(&i.to_be_bytes())));
            records.insert(row.id.clone(), row);
        }
        let approved = records
            .keys()
            .map(|id| {
                (
                    id.clone(),
                    Votes {
                        count: 1,
                        missing: vec![],
                    },
                )
            })
            .collect();
        let log = Need::Keylog {
            person: "new owner".into(),
            after: None,
        };
        let change = Need::Change { version: 3 };
        for pending in [vec![log.clone()], vec![log.clone(), change.clone()]] {
            assert!(matches!(
                keep_top(&records, &approved, 2, &first.project, &first.branch, &pending),
                Err(Failure::CannotVerify {
                    code: "D-LIMIT", need, ..
                }) if need == [log.clone(), change.clone()]
            ));
        }
        let parked = keep_top(
            &records,
            &BTreeMap::new(),
            2,
            &first.project,
            &first.branch,
            &[],
        )
        .unwrap();
        assert!(parked.is_empty());
        assert_eq!(records.len(), MAX_CHANGES + 2);
        let future = keep_top(&records, &approved, 1, &first.project, &first.branch, &[]).unwrap();
        assert_eq!(future, BTreeSet::from([first.id.clone()]));
        let retired = keep_top(&records, &approved, 3, &first.project, &first.branch, &[]).unwrap();
        assert!(retired.is_empty());
    }

    #[test]
    fn a_record_with_a_fixed_vote_for_its_rival_can_be_beyond_recovery() {
        let mut votes = Votes {
            count: 1,
            missing: vec![Need::Keylog {
                person: "undecided".into(),
                after: None,
            }],
        };
        assert!(!votes.can_reach(3));
        assert!(votes.can_reach(2));
        votes.missing.clear();
        assert!(!votes.can_reach(2));
    }

    #[test]
    fn only_a_fetch_that_can_complete_a_carry_is_requested() {
        let first = act(1, None);
        let mut walk = test_walk(&[&first], 2);
        let mut votes = approvals_for_all(&walk);
        walk.remember("unusable".into());
        walk.carry(0, "change", Some("unusable"), &votes).unwrap();
        assert_eq!(walk.ended.take().as_deref(), Some("change"));
        votes.insert(first.id.clone(), Votes::default());
        walk.carry(0, "change", Some(&first.id), &votes).unwrap();
        assert_eq!(walk.ended.take().as_deref(), Some("change"));
        let need = Need::Keylog {
            person: "owner".into(),
            after: None,
        };
        votes.get_mut(&first.id).unwrap().missing.push(need.clone());
        assert!(matches!(
            walk.carry(0, "change", Some(&first.id), &votes),
            Err(Failure::CannotVerify { code: "D-CARRY-NEED", need: pending, .. }) if pending == [need]
        ));
        assert!(walk.chain.is_empty());
    }

    #[test]
    fn another_carry_cannot_reopen_a_broken_path() {
        let first = act(1, None);
        let wrong = act(2, None);
        let later = act(3, Some(&first.id));
        let mut walk = test_walk(&[&first, &wrong, &later], 4);
        let votes = approvals_for_all(&walk);
        walk.apply_carries(
            &[
                ("second", Some(&first.id)),
                ("third", Some(&wrong.id)),
                ("fourth", Some(&later.id)),
            ],
            &votes,
        )
        .unwrap();
        assert_eq!(walk.ended.as_deref(), Some("third"));
        assert_eq!(walk.chain, std::slice::from_ref(&first.id));
        assert!(walk.dropped.is_empty());
    }

    #[test]
    fn a_later_omission_restarts_after_missing_or_disconnected_carries() {
        let first = act(1, None);
        let wrong = act(2, None);
        let fresh = act(4, None);
        for tip in [wrong.id.as_str(), "missing"] {
            let mut walk = test_walk(&[&first, &wrong, &fresh], 4);
            let votes = approvals_for_all(&walk);
            let changes = [
                ("second", Some(first.id.as_str())),
                ("third", Some(tip)),
                ("fourth", None),
            ];
            walk.apply_carries(&changes, &votes).unwrap();
            walk.extend_top(&[], &votes).unwrap();
            assert_eq!(walk.chain, std::slice::from_ref(&fresh.id));
            assert_eq!(walk.segments.len(), 1);
            assert_eq!(walk.segments[0].opener, fresh.id);
            assert!(walk.ended.is_none());
            assert_eq!(walk.dropped.get(&first.id).unwrap(), "fourth");
            assert_eq!(walk.dropped.get(&wrong.id).unwrap(), "fourth");
            assert!(!walk.dropped.contains_key(&fresh.id));
        }
    }

    /// Model case R5-CONNECT. The first change keeps a grant. The next
    /// change may extend it, but cannot append an unrelated start to it.
    #[test]
    fn a_missing_sixty_fifth_predecessor_cannot_complete_a_carry() {
        let mut tip = statement_id(b"missing");
        let mut records = Vec::new();
        for _ in 0..MAX_CHANGES {
            let record = act(1, Some(&tip));
            tip = record.id.clone();
            records.push(record);
        }
        let mut walk = test_walk(&records.iter().collect::<Vec<_>>(), 2);
        let votes = approvals_for_all(&walk);
        walk.carry(0, "change", Some(&tip), &votes).unwrap();
        assert_eq!(walk.ended.as_deref(), Some("change"));
        assert!(walk.chain.is_empty());
    }

    #[test]
    fn a_second_omission_replaces_the_first_for_every_dropped_grant() {
        let first = act(1, None);
        let second = act(2, None);
        let mut w = test_walk(&[&first, &second], 3);
        w.apply_carries(&[("change2", None), ("change3", None)], &BTreeMap::new())
            .unwrap();
        assert_eq!(w.dropped[&first.id], "change3");
        assert_eq!(w.dropped[&second.id], "change3");
        assert_eq!(w.last_omission.as_deref(), Some("change3"));
    }

    #[test]
    fn a_carried_path_must_reach_the_previously_carried_tip() {
        let first = act(1, None);
        let other = act(2, None);
        let next = act(2, Some(&first.id));
        let mut walk = test_walk(&[&first, &other, &next], 3);
        let votes = approvals_for_all(&walk);
        walk.carry(0, "change2", Some(&first.id), &votes).unwrap();
        assert_eq!(walk.chain.len(), 1);
        assert!(walk.ended.is_none());

        assert!(matches!(
            walk.carry(1, "change3", Some("unavailable"), &votes),
            Err(Failure::CannotVerify {
                code: "D-CARRY-NEED",
                ..
            })
        ));
        walk.carry(1, "change3", Some(&other.id), &votes).unwrap();
        assert_eq!(walk.ended.as_deref(), Some("change3"));
        assert_eq!(walk.chain, std::slice::from_ref(&first.id));
        assert_eq!(walk.segments[0].live, first.id);

        // The same approval with a connected predecessor is a renewal.
        walk.ended = None;
        walk.carry(1, "change3", Some(&next.id), &votes).unwrap();
        assert!(walk.ended.is_none());
        assert_eq!(walk.chain.len(), 2);
        assert_eq!(walk.segments.len(), 1);
        assert_eq!(walk.segments[0].live, next.id);
    }
}
