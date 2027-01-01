const F7: &str = "The time is not in the form YYYY-MM-DDTHH:MM:SSZ.";

// Count leap years in [0, year). Year zero is a leap year.
fn days_before_year(year: u32) -> u32 {
    365 * year + year.div_ceil(4) - year.div_ceil(100) + year.div_ceil(400)
}

fn month_lengths(year: u32) -> [u32; 12] {
    let mut lengths = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if days_before_year(year + 1) - days_before_year(year) == 366 {
        lengths[1] = 29;
    }
    lengths
}

/// The wire time has one-second resolution and uses the proleptic Gregorian calendar.
/// Use floor division for dates before the Unix epoch.
pub fn format_scope_time(ms: i64) -> Result<String, &'static str> {
    let days = ms.div_euclid(86_400_000) + i64::from(days_before_year(1970));
    if !(0..i64::from(days_before_year(10_000))).contains(&days) {
        return Err(F7);
    }
    let mut year = 0;
    let mut upper = 10_000;
    while year + 1 < upper {
        let middle = (year + upper) / 2;
        if i64::from(days_before_year(middle)) > days {
            upper = middle;
        } else {
            year = middle;
        }
    }
    let mut day = days as u32 - days_before_year(year) + 1;
    let mut month = 1;
    for length in month_lengths(year) {
        if day <= length {
            break;
        }
        day -= length;
        month += 1;
    }
    let sec = ms.rem_euclid(86_400_000) / 1000;
    Ok(format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        sec / 3600,
        sec / 60 % 60,
        sec % 60
    ))
}

/// Parse an exact UTC grant or head expiry into milliseconds since the Unix epoch.
pub fn parse_scope_time(text: &str) -> Result<i64, &'static str> {
    let b = text.as_bytes();
    if b.len() != 20
        || b[4] != b'-'
        || b[7] != b'-'
        || b[10] != b'T'
        || b[13] != b':'
        || b[16] != b':'
        || b[19] != b'Z'
    {
        return Err(F7);
    }
    let number = |digits: &[u8]| {
        digits.iter().try_fold(0u32, |n, &ch| {
            if !ch.is_ascii_digit() {
                return Err(F7);
            }
            Ok(10 * n + u32::from(ch - b'0'))
        })
    };
    let year = number(&b[..4])?;
    let month = number(&b[5..7])? as usize;
    let day = number(&b[8..10])?;
    let hour = number(&b[11..13])?;
    let minute = number(&b[14..16])?;
    let second = number(&b[17..19])?;

    let lengths = month_lengths(year);
    if !(1..=12).contains(&month)
        || !(1..=lengths[month - 1]).contains(&day)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return Err(F7);
    }
    let date = days_before_year(year) + lengths[..month - 1].iter().sum::<u32>() + day - 1;
    let days = i64::from(date) - i64::from(days_before_year(1970));
    let seconds = hour * 3600 + minute * 60 + second;
    Ok((days * 86_400 + i64::from(seconds)) * 1000)
}

/// Registry timestamps also allow offsets, minute precision and fractional seconds.
/// Use the same millisecond precision as the site's registry reader. Scope times
/// themselves still have exactly one spelling.
fn registry_time(raw: &str) -> Result<i64, &'static str> {
    const INVALID: &str = "Invalid ISO-8601 timestamp";
    const IMPOSSIBLE: &str = "Unparseable timestamp";
    fn pair(s: &str) -> Result<i64, &'static str> {
        if s.len() == 2 && s.bytes().all(|b| b.is_ascii_digit()) {
            s.parse().map_err(|_| INVALID)
        } else {
            Err(INVALID)
        }
    }
    if !raw.is_ascii() || raw.len() < 17 {
        return Err(INVALID);
    }
    let (local, offset) = if let Some(local) = raw.strip_suffix('Z') {
        (local, Some(0))
    } else {
        let (local, suffix) = raw.split_at(raw.len() - 6);
        let sign = match suffix.as_bytes()[0] {
            b'+' => 1,
            b'-' => -1,
            _ => return Err(INVALID),
        };
        let hours = pair(&suffix[1..3])?;
        let minutes = pair(&suffix[4..])?;
        if &suffix[3..4] != ":" {
            return Err(INVALID);
        }
        (
            local,
            (hours <= 23 && minutes <= 59).then_some(sign * (hours * 60 + minutes)),
        )
    };
    if local.len() < 16 || &local[10..11] != "T" || &local[13..14] != ":" {
        return Err(INVALID);
    }
    if !local[..10].bytes().enumerate().all(|(i, b)| match i {
        4 | 7 => b == b'-',
        _ => b.is_ascii_digit(),
    }) {
        return Err(INVALID);
    }
    let h = pair(&local[11..13])?;
    let m = pair(&local[14..16])?;
    let (s, fraction) = match local[16..].strip_prefix(':') {
        None if local.len() == 16 => (0, ""),
        Some(t) => match t.split_once('.') {
            Some((s, f)) if !f.is_empty() && f.bytes().all(|b| b.is_ascii_digit()) => (pair(s)?, f),
            _ => (pair(t)?, ""),
        },
        _ => return Err(INVALID),
    };
    let offset = offset.ok_or(IMPOSSIBLE)?;
    let day = parse_scope_time(&format!("{}T00:00:00Z", &local[..10])).map_err(|_| IMPOSSIBLE)?;
    if h > 24
        || m > 59
        || s > 59
        || (h == 24 && (m != 0 || s != 0 || fraction.bytes().any(|b| b != b'0')))
    {
        return Err(IMPOSSIBLE);
    }
    let ms = fraction
        .bytes()
        .chain([b'0'; 3])
        .take(3)
        .fold(0i64, |n, ch| n * 10 + i64::from(ch - b'0'));
    Ok(day + ((h * 60 + m - offset) * 60 + s) * 1000 + ms)
}

/// Pass the time from a verified scope check. At this instant the list or entry
/// can no longer direct requests or be saved as the next trusted list.
pub fn effective_registry_deadline(
    usable_until: Option<&str>,
    registry_expires: &str,
    entry_expires: Option<&str>,
) -> Result<i64, String> {
    let mut deadline =
        registry_time(registry_expires).map_err(|why| format!("{why} for expires."))?;
    if let Some(entry) = entry_expires {
        let end = registry_time(entry).map_err(|why| format!("{why} for entry.expires."))?;
        deadline = deadline.min(end);
    }
    if let Some(until) = usable_until {
        deadline = deadline.min(parse_scope_time(until)?);
    }
    Ok(deadline)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_deadlines_distinguish_the_form_from_an_impossible_date_in_reader_order() {
        let valid = "2030-01-01T00:00:00Z";
        let invalid = "2030-01-01";
        let impossible = "2030-02-29T00:00:00Z";
        for (registry, entry, reason) in [
            (invalid, valid, "Invalid ISO-8601 timestamp for expires."),
            (impossible, invalid, "Unparseable timestamp for expires."),
            (
                valid,
                invalid,
                "Invalid ISO-8601 timestamp for entry.expires.",
            ),
            (
                valid,
                impossible,
                "Unparseable timestamp for entry.expires.",
            ),
            (valid, valid, F7),
        ] {
            assert_eq!(
                effective_registry_deadline(Some(invalid), registry, Some(entry)).unwrap_err(),
                reason
            );
        }
    }

    #[test]
    fn registry_deadlines_use_the_earliest_instant() {
        let registry = "1970-01-01T01:00:00.93896+01:00";
        let scoped = Some("1970-01-01T00:00:00Z");
        assert_eq!(effective_registry_deadline(None, registry, None), Ok(938));
        assert_eq!(effective_registry_deadline(scoped, registry, None), Ok(0));
        assert_eq!(
            effective_registry_deadline(scoped, registry, Some("1969-12-31T23:59:59.999Z")),
            Ok(-1)
        );
        assert_eq!(
            effective_registry_deadline(None, registry, Some("1970-01-01T00:00:00.2Z")),
            Ok(200)
        );
        assert_eq!(registry_time("1969-12-31T24:00Z"), Ok(0));
        assert_eq!(registry_time("1969-12-31T22:30-01:30"), Ok(0));
        assert_eq!(registry_time("1970-01-01T00:00:00.05Z"), Ok(50));
        assert!(effective_registry_deadline(Some(registry), registry, None).is_err());
        for invalid in [
            "1970-01-01T00:00:00.Z",
            "1970-01-01T00:00:00.1aZ",
            "1970-01-01T24:00:00.0009Z",
            "1970-01-01T00:00+24:00",
            "1970-01-01T00:00+01:60",
            "1970-02-29T00:00Z",
            "1970-02-01T00:00:60Z",
            "1970-01-01T00:00",
            "1970-01-01T00:00Z\n",
            "1970-01-01T00:00é",
            "1970-01-01T+1:00Z",
        ] {
            assert!(
                effective_registry_deadline(scoped, registry, Some(invalid)).is_err(),
                "{invalid:?}"
            );
        }
    }

    #[test]
    fn display_uses_the_same_utc_calendar_as_the_reader() {
        for text in [
            "0000-01-01T00:00:00Z",
            "0000-02-29T23:59:59Z",
            "1900-03-01T00:00:00Z",
            "1969-12-31T23:59:59Z",
            "1970-01-01T00:00:00Z",
            "2000-02-29T00:00:00Z",
            "2026-12-19T03:45:59Z",
            "9999-12-31T23:59:59Z",
        ] {
            let ms = parse_scope_time(text).unwrap();
            assert_eq!(format_scope_time(ms).unwrap(), text);
            assert_eq!(format_scope_time(ms + 999).unwrap(), text);
        }
        assert_eq!(format_scope_time(-1).unwrap(), "1969-12-31T23:59:59Z");
        for ms in [i64::MIN, i64::MAX] {
            assert!(format_scope_time(ms).is_err());
        }
    }

    #[test]
    fn scope_times_match_utc_milliseconds() {
        for (text, ms) in [
            ("0000-01-01T00:00:00Z", -62_167_219_200_000),
            ("0000-02-29T00:00:00Z", -62_162_121_600_000),
            ("0099-01-01T00:00:00Z", -59_042_995_200_000),
            ("1900-03-01T00:00:00Z", -2_203_891_200_000),
            ("1969-12-31T23:59:59Z", -1000),
            ("1970-01-01T00:00:00Z", 0),
            ("2000-02-29T12:34:56Z", 951_827_696_000),
            ("9999-12-31T23:59:59Z", 253_402_300_799_000),
        ] {
            assert_eq!(parse_scope_time(text), Ok(ms), "{text}");
        }
    }

    #[test]
    fn refuses_other_spellings_and_invalid_dates() {
        for text in [
            "",
            "1900-02-29T00:00:00Z",
            "2023-02-29T00:00:00Z",
            "2024-04-31T00:00:00Z",
            "2024-01-00T00:00:00Z",
            "2024-00-01T00:00:00Z",
            "2024-13-01T00:00:00Z",
            "2024-01-01T24:00:00Z",
            "2024-01-01T23:60:00Z",
            "2024-01-01T23:59:60Z",
            "2024-01-01T00:00:00.000Z",
            "2024-01-01T00:00:00+00:00",
            "2024-01-01 00:00:00Z",
            "2024-01-01T00:00:00z",
            "2024-01-01T00:00:00Z\n",
            "+001-01-01T00:00:00Z",
            "20é-01-01T00:00:00Z",
        ] {
            assert_eq!(parse_scope_time(text), Err(F7), "{text:?}");
        }
    }
}
