//! Device signatures already checked against one person's named log entry.
//! Keep every valid alternative until we know which keys two people share.
use crate::sshsig::{fingerprint, read_public_key};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Default)]
pub(crate) struct Devices {
    required: BTreeSet<String>,
    suites: BTreeMap<String, BTreeSet<String>>,
}

impl Devices {
    pub(crate) fn require(&mut self, suite: &str) {
        self.required.insert(suite.to_owned());
    }

    /// The caller has checked this canonical device line and its signature.
    pub(crate) fn record(&mut self, key: &str) {
        if let Some((suite, _)) = key.split_once(' ') {
            // An optional signature can still share a key needed by another person.
            self.suites
                .entry(suite.to_owned())
                .or_default()
                .insert(key.to_owned());
        }
    }

    /// A signer of a scope head needs any one active device, regardless of
    /// its suite. Keep all alternatives until shared devices are removed.
    pub(crate) fn record_alternative(&mut self, key: &str) {
        const ANY: &str = "any";
        self.require(ANY);
        self.suites
            .entry(ANY.to_owned())
            .or_default()
            .insert(key.to_owned());
    }

    pub(crate) fn keys(&self) -> impl Iterator<Item = &str> {
        self.suites.values().flatten().map(String::as_str)
    }

    pub(crate) fn complete(&self) -> bool {
        !self.required.is_empty()
            && self
                .required
                .iter()
                .all(|suite| self.suites.contains_key(suite))
    }
}

/// Test for possible overlap before spending time on later releases. An owner
/// whose signature is valid only through that chain can change the result.
pub(crate) fn might_share<'a>(pairs: impl Iterator<Item = (&'a str, &'a str)>) -> bool {
    let mut seen = BTreeMap::new();
    for (person, key) in pairs {
        if seen
            .insert(key, person)
            .is_some_and(|first| first != person)
        {
            return true;
        }
    }
    false
}

pub(crate) struct Approvals {
    pub(crate) people: BTreeSet<String>,
    shared: BTreeMap<String, Vec<String>>,
    // These keys signed for an owner whose named history is missing.
    // Withhold them from the count without claiming confirmed sharing.
    uncertain: BTreeSet<String>,
}

impl Approvals {
    pub(crate) fn independent_key(&self, key: &str) -> bool {
        !self.shared.contains_key(key) && !self.uncertain.contains(key)
    }

    pub(crate) fn missing<'a>(&'a self, devices: &'a Devices) -> impl Iterator<Item = &'a String> {
        devices.required.iter().filter(|suite| {
            !devices
                .suites
                .get(*suite)
                .is_some_and(|keys| keys.iter().any(|key| self.independent_key(key)))
        })
    }

    // A reader reports fingerprints only. Compare full canonical keys when counting.
    pub(crate) fn warnings(&self, role: &str) -> Vec<String> {
        let mut conflicts: Vec<_> = self
            .shared
            .iter()
            .map(|(key, people)| {
                let public = read_public_key(key).expect("already verified device");
                (fingerprint(&public.blob), people)
            })
            .collect();
        conflicts.sort_unstable();
        conflicts
            .into_iter()
            .map(|(id, people)| {
                format!(
                    "The device key {id} has signatures for {} {role} ({}). It counts for none.",
                    people.len(),
                    people.join(", ")
                )
            })
            .collect()
    }
}

/// Incomplete signers cannot disqualify another person's device.
/// Exclude shared devices simultaneously, then look for alternatives.
pub(crate) fn independent(people: &BTreeMap<String, Devices>) -> Approvals {
    independent_with(people, BTreeSet::new())
}

pub(crate) fn independent_with(
    people: &BTreeMap<String, Devices>,
    uncertain: BTreeSet<String>,
) -> Approvals {
    let mut shared = BTreeMap::<String, Vec<String>>::new();
    for (person, devices) in people.iter().filter(|(_, devices)| devices.complete()) {
        for key in devices.suites.values().flatten() {
            shared.entry(key.clone()).or_default().push(person.clone());
        }
    }
    shared.retain(|_, owners| owners.len() > 1);
    let mut result = Approvals {
        people: BTreeSet::new(),
        shared,
        uncertain,
    };
    result.people = people
        .iter()
        .filter(|(_, d)| !d.required.is_empty() && result.missing(d).next().is_none())
        .map(|(person, _)| person.clone())
        .collect();
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn signatures(suites: &[&str], labels: &[&str]) -> Devices {
        let mut result = Devices::default();
        for suite in suites {
            result.require(suite);
        }
        for label in labels {
            result.record(label);
        }
        result
    }

    #[test]
    fn possible_sharing_blocks_only_the_key_in_question_without_a_warning() {
        let mut people = BTreeMap::from([("one".into(), signatures(&["x"], &["x first"]))]);
        let uncertain = BTreeSet::from(["x first".to_owned()]);
        let missing = independent_with(&people, uncertain.clone());
        assert!(missing.people.is_empty());
        assert!(missing.warnings("owners").is_empty());
        people.get_mut("one").unwrap().record("x alternate");
        assert_eq!(independent_with(&people, uncertain).people.len(), 1);
    }

    #[test]
    fn optional_keys_can_conflict_but_are_never_required() {
        let mut people = BTreeMap::new();
        people.insert("one".into(), signatures(&["x"], &["x shared"]));
        assert_eq!(independent(&people).people.len(), 1);
        people.insert("two".into(), signatures(&["y"], &["y second", "x shared"]));
        assert_eq!(
            independent(&people).people,
            BTreeSet::from(["two".to_owned()])
        );
        people.get_mut("one").unwrap().record("x first");
        assert_eq!(independent(&people).people.len(), 2);
    }

    #[test]
    fn later_evidence_can_introduce_an_overlap_despite_an_initial_approval() {
        let mut people = BTreeMap::new();
        people.insert("one".into(), signatures(&["x"], &["x shared"]));
        people.insert("two".into(), signatures(&["x", "y"], &["x shared"]));
        assert_eq!(independent(&people).people.len(), 1);
        assert!(might_share(
            [("one", "x shared"), ("two", "x shared")].into_iter()
        ));
        assert!(!might_share(
            [("one", "x first"), ("one", "x first"), ("two", "x second")].into_iter()
        ));
        people.get_mut("two").unwrap().record("y retained");
        assert!(independent(&people).people.is_empty());
    }

    #[test]
    fn duplicates_and_incomplete_signers_cannot_cancel_an_approval() {
        let mut people = BTreeMap::new();
        people.insert("one".into(), signatures(&["x"], &["x first", "x first"]));
        people.insert("two".into(), signatures(&["x", "y"], &["x first"]));
        assert_eq!(
            independent(&people).people,
            BTreeSet::from(["one".to_owned()])
        );
        people.get_mut("two").unwrap().record("y second");
        assert!(independent(&people).people.is_empty());
    }

    #[test]
    fn shared_keys_are_excluded_together_and_unique_alternatives_survive() {
        let mut people = BTreeMap::new();
        people.insert(
            "one".into(),
            signatures(&["x", "y"], &["x shared", "y first"]),
        );
        people.insert(
            "two".into(),
            signatures(&["x", "y"], &["x shared", "y shared"]),
        );
        people.insert(
            "three".into(),
            signatures(&["x", "y"], &["x third", "y shared"]),
        );
        assert!(independent(&people).people.is_empty());
        people.get_mut("one").unwrap().record("x first");
        people.get_mut("three").unwrap().record("y third");
        assert_eq!(
            independent(&people).people,
            BTreeSet::from(["one".to_owned(), "three".to_owned()])
        );
    }
}
