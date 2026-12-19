//! Shared rules for publishing under a grant.
mod names;
mod time;
pub use names::folder_name;
pub use time::{effective_registry_deadline, format_scope_time, parse_scope_time};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Software,
    Registry,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reader {
    Plain,
    Scoped(Role),
    Bad,
}

/// An invalid reserved name must never fall back to ordinary ownership.
pub fn reader_of(project: &str) -> Reader {
    let (role, name) = if let Some(name) = project.strip_prefix("software:") {
        (Role::Software, name)
    } else if let Some(name) = project.strip_prefix("registry:") {
        (Role::Registry, name)
    } else {
        return Reader::Plain;
    };
    let alnum = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    if name.len() <= 64
        && name.bytes().next().is_some_and(alnum)
        && name
            .bytes()
            .all(|b| alnum(b) || matches!(b, b'.' | b'_' | b'-'))
    {
        Reader::Scoped(role)
    } else {
        Reader::Bad
    }
}
