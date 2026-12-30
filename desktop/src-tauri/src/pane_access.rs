use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex, Weak};

/// Reads and attachment startup must not overlap on the same local pane.
pub(crate) fn gate(pane: &str) -> Arc<Mutex<()>> {
    static GATES: LazyLock<Mutex<HashMap<String, Weak<Mutex<()>>>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));
    let mut gates = crate::lock_or_recover(&GATES);
    gates.retain(|_, gate| gate.strong_count() > 0);
    if let Some(gate) = gates.get(pane).and_then(Weak::upgrade) {
        return gate;
    }
    let gate = Arc::new(Mutex::new(()));
    gates.insert(pane.to_owned(), Arc::downgrade(&gate));
    gate
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_read_and_an_attach_share_ownership_only_for_the_same_pane() {
        let read = gate("w1:p1");
        let held = read.lock().unwrap();
        let attach = gate("w1:p1");
        assert!(attach.try_lock().is_err());
        assert!(gate("w1:p2").try_lock().is_ok());
        drop(held);
        assert!(attach.try_lock().is_ok());
    }
}
