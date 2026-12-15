//! Stable, collision-free window identities and UTF-8 app routes.
pub(crate) fn label(project: &str) -> String {
    let bytes: String = project.as_bytes().iter().map(|b| format!("{b:02x}")).collect();
    format!("project-{bytes}")
}

pub(crate) fn route(project: &str) -> String {
    let query: String = project.as_bytes().iter().map(|b| format!("%{b:02X}")).collect();
    format!("index.html?project={query}")
}

/// Lookup and creation run under the caller's open lock, including focus.
pub(crate) fn open_or_focus<W, E>(
    find: impl FnOnce() -> Option<W>,
    create: impl FnOnce() -> Result<W, E>,
    focus: impl FnOnce(&W) -> Result<(), E>,
) -> Result<W, E> {
    let window = match find() { Some(window) => window, None => create()? };
    focus(&window)?;
    Ok(window)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn routes_preserve_unicode_and_reserved_characters_without_label_collisions() {
        assert_eq!(route("a &/é"), "index.html?project=%61%20%26%2F%C3%A9");
        assert_ne!(label("a/b"), label("a_b"));
        assert_ne!(label("Alpha"), label("alpha"));
        assert_eq!(label("trantor"), "project-7472616e746f72");
    }

    #[test]
    fn repeated_opens_focus_one_window_and_close_allows_recreation() {
        let windows = RefCell::new(None);
        let created = RefCell::new(0);
        let focused = RefCell::new(Vec::new());
        let open = || open_or_focus(
            || *windows.borrow(),
            || { *created.borrow_mut() += 1; let id = *created.borrow(); *windows.borrow_mut() = Some(id); Ok::<_, String>(id) },
            |id| { focused.borrow_mut().push(*id); Ok(()) },
        );
        assert_eq!(open(), Ok(1));
        assert_eq!(open(), Ok(1));
        assert_eq!(*focused.borrow(), vec![1, 1]);
        *windows.borrow_mut() = None;
        assert_eq!(open(), Ok(2));
        assert_eq!(*created.borrow(), 2);
    }

    #[test]
    fn creation_and_focus_errors_reach_the_caller() {
        assert_eq!(open_or_focus(|| None::<u32>, || Err("create"), |_| Ok(())), Err("create"));
        assert_eq!(open_or_focus(|| Some(1), || Ok(2), |_| Err("focus")), Err("focus"));
    }
}
