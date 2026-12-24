use super::*;
use crate::test_support::Bus;
use serde_json::json;
use std::os::unix::fs::PermissionsExt;
use std::sync::atomic::AtomicBool;

type Setter = (&'static str, fn(u32));

/// Every setter in this app that rewrites config.json.
fn setters() -> [Setter; 7] {
    [
        ("draft", |n| {
            let draft = json!({ "text": n.to_string(), "chips": [] }).to_string();
            crate::composer_draft::set("p".into(), draft).unwrap();
        }),
        ("lens", |n| {
            crate::project_lens::set("p".into(), n.to_string()).unwrap();
        }),
        ("panel", |n| {
            crate::right_panel::set("p".into(), n.to_string(), "pane".into()).unwrap();
        }),
        ("onboarding", |n| {
            crate::onboarding::set_step(n.to_string()).unwrap();
        }),
        ("dismissal", |n| {
            crate::dismissals::dismiss("p".into(), n.to_string()).unwrap();
        }),
        ("relay", |n| {
            crate::remote::save_setting("relayPreviewToPhone", n % 2 == 0).unwrap();
        }),
        ("folder", |_| {
            crate::projects_folder::project_folder_set("p".into(), std::env::temp_dir()).unwrap();
        }),
    ]
}

#[test]
fn every_setter_keeps_config_private_and_leaves_nothing_behind() {
    let bus = Bus::new("mode");
    for (name, set) in setters() {
        fs::write(bus.config(), "{\"machines\":{}}").unwrap();
        fs::set_permissions(bus.config(), fs::Permissions::from_mode(0o600)).unwrap();
        set(1);
        let mode = fs::metadata(bus.config()).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "{name} made it {mode:o}");
        assert!(fs::read_to_string(bus.config()).unwrap().contains("machines"), "{name}");
        let files: Vec<_> = fs::read_dir(&bus.dir).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(files, ["config.json"], "{name}");
    }
}

#[test]
fn a_read_during_any_setter_sees_a_whole_config() {
    let bus = Bus::new("torn");
    for (name, set) in setters() {
        let pad = "x".repeat(200_000);
        fs::write(bus.config(), json!({ "projectsRoot": "/chosen", "pad": pad }).to_string()).unwrap();
        let done = AtomicBool::new(false);
        let torn = std::thread::scope(|scope| {
            let reader = scope.spawn(|| {
                let mut torn = 0;
                while !done.load(Ordering::SeqCst) {
                    let raw = fs::read_to_string(bus.config()).unwrap();
                    torn += u32::from(serde_json::from_str::<Value>(&raw).is_err());
                }
                torn
            });
            (0..150).for_each(set);
            done.store(true, Ordering::SeqCst);
            reader.join().unwrap()
        });
        assert_eq!(torn, 0, "{name}: reads that found half a file");
    }
}

#[test]
fn a_linked_config_stays_a_link() {
    let bus = Bus::new("link");
    let real = bus.dir.join("real.json");
    fs::write(&real, "{}").unwrap();
    std::os::unix::fs::symlink(&real, bus.config()).unwrap();
    write(&bus.config(), &json!({ "a": 1 })).unwrap();
    assert!(fs::symlink_metadata(bus.config()).unwrap().is_symlink());
    assert!(fs::read_to_string(real).unwrap().contains("\"a\""));
}
