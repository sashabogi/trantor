use std::collections::HashSet;

pub(super) fn full_auto(harness: Option<&str>, baton: Option<&str>) -> bool {
    harness == Some("bypass") && baton == Some("auto")
}

/// Claim before launching, once per project/session rather than once per gauge value. A
/// successor can hand off too; a stale predecessor reading can never re-arm the old session.
pub(super) fn claim(
    claimed: &mut HashSet<(String, String)>,
    project: &str,
    session: &str,
    frac: f64,
    busy: bool,
) -> bool {
    !busy && !session.is_empty() && frac.is_finite() && frac >= 0.90
        && claimed.insert((project.to_string(), session.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_persisted_dials_are_required() {
        assert!(full_auto(Some("bypass"), Some("auto")));
        assert!(!full_auto(Some("prompt"), Some("auto")));
        assert!(!full_auto(Some("bypass"), Some("ask")));
        assert!(!full_auto(None, None));
    }

    #[test]
    fn offscreen_project_crosses_once_even_as_its_gauge_keeps_growing() {
        let mut claimed = HashSet::new();
        assert!(!claim(&mut claimed, "background", "session-1", 0.89, false));
        assert!(claim(&mut claimed, "background", "session-1", 0.90, false));
        assert!(!claim(&mut claimed, "background", "session-1", 0.90, false));
        assert!(!claim(&mut claimed, "background", "session-1", 0.94, false));
        assert!(claim(&mut claimed, "foreground", "session-2", 0.92, false));
    }

    #[test]
    fn successor_rearms_but_a_late_predecessor_does_not() {
        let mut claimed = HashSet::new();
        assert!(claim(&mut claimed, "p", "old", 0.92, false));
        assert!(claim(&mut claimed, "p", "new", 0.92, false));
        assert!(!claim(&mut claimed, "p", "old", 0.95, false));
    }

    #[test]
    fn running_chain_and_unknown_gauge_do_not_consume_a_claim() {
        let mut claimed = HashSet::new();
        assert!(!claim(&mut claimed, "p", "s", 0.92, true));
        assert!(!claim(&mut claimed, "p", "s", f64::NAN, false));
        assert!(!claim(&mut claimed, "p", "s", f64::INFINITY, false));
        assert!(!claim(&mut claimed, "p", "", 0.92, false));
        assert!(claim(&mut claimed, "p", "s", 0.92, false));
    }
}
