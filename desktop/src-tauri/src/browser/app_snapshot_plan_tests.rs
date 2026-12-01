use super::*;

fn content() -> Frame {
    Frame::new(0.0, 0.0, 1200.0, 800.0)
}

fn visible(frame: Frame) -> Candidate {
    Candidate { frame, hidden: false, alpha: 1.0, in_window: true }
}

fn labels(n: usize) -> Vec<String> {
    (0..n).map(|i| format!("w{i}")).collect()
}

#[test]
fn a_webview_inside_the_window_is_visible() {
    assert_eq!(not_visible(&visible(content()), &content()), None);
    let partly_out = visible(Frame::new(1100.0, 700.0, 400.0, 400.0));
    assert_eq!(not_visible(&partly_out, &content()), None);
}

#[test]
fn hidden_transparent_detached_zero_size_and_offscreen_webviews_are_not_asked() {
    let base = visible(Frame::new(40.0, 80.0, 900.0, 600.0));
    let cases = [
        (Candidate { hidden: true, ..base }, "hidden"),
        (Candidate { alpha: 0.0, ..base }, "transparent"),
        (Candidate { alpha: f64::NAN, ..base }, "transparent"),
        (Candidate { in_window: false, ..base }, "detached"),
        (Candidate { frame: Frame::new(40.0, 80.0, 0.0, 600.0), ..base }, "zero size"),
        (Candidate { frame: Frame::new(40.0, 80.0, 900.0, -5.0), ..base }, "zero size"),
        (Candidate { frame: Frame::new(-10000.0, 80.0, 900.0, 600.0), ..base }, "offscreen"),
        (Candidate { frame: Frame::new(1200.0, 0.0, 300.0, 300.0), ..base }, "offscreen"),
    ];
    for (c, why) in cases {
        assert_eq!(not_visible(&c, &content()), Some(why), "{c:?}");
    }
}

#[test]
fn select_keeps_tree_order_and_takes_the_largest_visible_webview_as_main() {
    let found = [
        Candidate { hidden: true, ..visible(content()) },
        visible(Frame::new(40.0, 80.0, 300.0, 200.0)),
        visible(Frame::new(0.0, 0.0, 1200.0, 800.0)),
        visible(Frame::new(-10000.0, 0.0, 1200.0, 800.0)),
        visible(Frame::new(100.0, 100.0, 200.0, 200.0)),
    ];
    let (keep, main) = select(&found, &content());
    assert_eq!(keep, vec![1, 2, 4]);
    assert_eq!(main, Some(2));
}

#[test]
fn select_measures_main_by_the_part_inside_the_window() {
    let found = [visible(Frame::new(1100.0, 0.0, 5000.0, 5000.0)), visible(Frame::new(0.0, 0.0, 1000.0, 800.0))];
    assert_eq!(select(&found, &content()).1, Some(1));
}

#[test]
fn select_with_nothing_visible_has_no_main() {
    let found = [Candidate { hidden: true, ..visible(content()) }];
    assert_eq!(select(&found, &content()), (vec![], None));
    assert_eq!(select(&[], &content()), (vec![], None));
}

#[test]
fn every_layer_answered_composites_all_with_no_warning() {
    let states = vec![LayerState::Done, LayerState::Done];
    assert!(all_answered(&states));
    assert_eq!(settle(&states, &labels(2), 0), Settled::Composite { draw: vec![0, 1], skipped: vec![], warning: None });
}

#[test]
fn a_layer_that_never_answered_is_skipped_and_the_rest_composited() {
    let states = vec![LayerState::Done, LayerState::Pending, LayerState::Done, LayerState::Failed("boom".into())];
    assert!(!all_answered(&states));
    match settle(&states, &labels(4), 0) {
        Settled::Composite { draw, skipped, warning } => {
            assert_eq!(draw, vec![0, 2]);
            assert_eq!(skipped, vec!["w1 (did not answer in time)".to_string(), "w3 (boom)".to_string()]);
            assert!(warning.is_some_and(|w| w.contains("2 of 4")));
        }
        other => panic!("expected a composite, got {other:?}"),
    }
}

#[test]
fn without_the_main_webview_there_is_no_picture() {
    let pending = settle(&[LayerState::Pending, LayerState::Done], &labels(2), 0);
    assert!(matches!(pending, Settled::Fail(ref m) if m.contains("did not answer")), "{pending:?}");
    let failed = settle(&[LayerState::Done, LayerState::Failed("no image".into())], &labels(2), 1);
    assert!(matches!(failed, Settled::Fail(ref m) if m.contains("no image")), "{failed:?}");
    assert!(matches!(settle(&[], &[], 0), Settled::Fail(_)));
}
