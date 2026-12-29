use super::*;
use serde_json::json;
use std::path::Path;
use ts_rs::Config;

const HEADER: &str = "// Written by `WRITE_WIRE=1 cargo test -p e2e-mobile-core wire_ts` from crates/e2e-mobile-core/src/types.rs. Do not edit.

export type Envelope<T> = { ok: true; value: T } | { ok: false; error: DriverFailure };
";

/// Every named type in `types.rs` that crosses as JSON, in the file's order.
fn wire_ts() -> String {
    let config = Config::default();
    let mut text = HEADER.to_owned();
    macro_rules! declare {
        ($($name:ident)*) => {
            $(
                text.push('\n');
                if let Some(docs) = <$name as TS>::docs() {
                    text.push_str(&docs);
                }
                text.push_str(&format!("export {}\n", <$name as TS>::decl(&config)));
            )*
        };
    }
    declare! {
        Platform DeviceKind DeviceBackend DeviceInfo DeviceList AndroidCoordinates DeviceSessionConfig SessionInfo
        Rect Point ViewportSize Orientation CoordinateUnit KeyboardInfo Checked Mixed RawNode RawSnapshot
        AppOpenParams AppInstallParams InstalledAppInfo ForegroundAppInfo SnapshotParams ScreenshotParams
        NodeTarget NodeTargetParent TapParams MultiTapParams LongPressParams SwipeParams DragParams FillParams TypeParams Key PressKeyParams
        SettleParams SettleResult Permission PermissionState PermissionParams LocationParams BiometricSensor BiometricMatch
        BiometricParams EnrollBiometricParams Appearance LocaleChange FoldPose HardwareButton RemoteKey AlertAction
        VideoStartParams VideoStopResult DoctorStatus DoctorCheck DoctorReport DriverErrorCode DriverFailure
    }
    // ts-rs leaves a space before some line breaks.
    text.lines().map(|line| format!("{}\n", line.trim_end())).collect()
}

#[test]
fn wire_ts_is_what_these_types_say() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/mobile-experimental/src/wire.ts");
    let current = wire_ts();
    if std::env::var_os("WRITE_WIRE").is_some() {
        std::fs::write(&path, &current).expect("wire.ts is written");
    }
    // A Windows checkout may carry CRLF.
    let committed = std::fs::read_to_string(&path).unwrap_or_default().replace("\r\n", "\n");
    assert!(committed == current, "packages/mobile-experimental/src/wire.ts is stale: run `WRITE_WIRE=1 cargo test -p e2e-mobile-core wire_ts`");
}

#[test]
fn an_envelope_has_a_value_or_an_error_and_never_both() {
    assert_eq!(envelope(Ok(())), json!({ "ok": true, "value": null }));
    let failed: Outcome<bool> = Err(DriverFailure::engine("adb went away").retryable().delivered());
    assert_eq!(
        envelope(failed),
        json!({ "ok": false, "error": { "code": "ENGINE_FAILURE", "message": "adb went away", "delivered": true, "retryable": false } })
    );
}

#[test]
fn a_secret_stays_out_of_debug_output() {
    let point = Point::default();
    let fill = FillParams { point, target: None, text: "hunter2".into(), sensitive: true, key_delay_ms: None };
    let typed = TypeParams { text: "hunter2".into(), sensitive: true, key_delay_ms: None };
    assert!(!format!("{fill:?} {typed:?}").contains("hunter2"));
}

#[test]
fn a_target_is_found_again_as_the_nearest_of_the_rows_that_look_like_it() {
    let row = |index: u32, label: &str, y: f64| RawNode {
        label: Some(label.into()),
        rect: Rect { x: 0.0, y, width: 100.0, height: 40.0 },
        ..RawNode::new(index, 1, "Cell")
    };
    let nodes = [row(0, "Delete", 0.0), row(1, "Delete", 200.0), row(2, "Edit", 90.0)];
    let target = |label: &str, y: f64| NodeTarget {
        role: "Cell".into(),
        identifier: None,
        label: Some(label.into()),
        rect: Rect { x: 0.0, y, width: 100.0, height: 40.0 },
        parent: None,
        secure: false,
        bundle_id: None,
        content: None,
    };
    assert_eq!(target("Delete", 170.0).find(&nodes, None).map(|node| node.index), Some(1));
    assert_eq!(target("Share", 0.0).find(&nodes, None), None);
}

#[test]
fn an_element_that_looks_the_same_in_another_app_is_not_the_target() {
    let field = |owner: Option<&str>| RawNode { bundle_id: owner.map(str::to_owned), ..RawNode::new(0, 1, "SecureTextField") };
    let target = NodeTarget {
        role: "SecureTextField".into(),
        identifier: None,
        label: None,
        rect: Rect::default(),
        parent: None,
        secure: true,
        bundle_id: Some("com.example.shop".into()),
        content: None,
    };
    let target_in = |owner: Option<&str>, app: &str| target.find(&[RawNode { secure: true, ..field(owner) }], Some(app)).is_some();
    assert_eq!([target_in(None, "com.example.shop"), target_in(None, "com.example.bank")], [true, false]);
    // Android names the app of a window that is not the one in front.
    assert_eq!([target_in(Some("com.example.shop"), "com.example.bank"), target_in(Some("com.example.bank"), "com.example.shop")], [true, false]);
}

#[test]
fn a_control_with_nothing_of_its_own_is_found_again_by_what_it_shows() {
    let button = |index: u32, y: f64| RawNode { rect: Rect { x: 0.0, y, width: 100.0, height: 40.0 }, ..RawNode::new(index, 1, "android.widget.Button") };
    let text = |index: u32, label: &str| RawNode { label: Some(label.into()), ..RawNode::new(index, 2, "android.widget.TextView") };
    let hidden = |index: u32| RawNode { invisible: true, ..text(index, "Draft") };
    let target = NodeTarget {
        role: "android.widget.Button".into(),
        identifier: None,
        label: None,
        rect: button(0, 100.0).rect,
        parent: None,
        secure: false,
        bundle_id: None,
        content: Some(vec!["Save".into()]),
    };
    let swapped = [button(0, 100.0), text(1, "Discard"), button(2, 200.0), text(3, "Save"), hidden(4)];
    assert_eq!(target.find(&swapped, None).map(|node| node.index), Some(2));
    assert_eq!(target.find(&swapped[..2], None), None);
}

#[test]
fn an_anonymous_trigger_follows_its_menu_when_rows_move() {
    let menu = |index, id: &str| RawNode { identifier: Some(id.into()), ..RawNode::new(index, 1, "PopUpButton") };
    let trigger = |index, y| RawNode { rect: Rect { x: 20.0, y, width: 80.0, height: 20.0 }, ..RawNode::new(index, 2, "Button") };
    let wrong = [menu(0, "other"), trigger(1, 100.0)];
    let right = [
        menu(2, "actions"),
        RawNode::new(3, 2, "Group"),
        RawNode { depth: 3, ..trigger(4, 200.0) },
        RawNode { depth: 2, ..menu(5, "nested") },
        RawNode { depth: 3, ..trigger(6, 101.0) },
    ];
    let target = NodeTarget {
        role: "Button".into(),
        identifier: None,
        label: None,
        rect: trigger(3, 100.0).rect,
        parent: Some(NodeTargetParent { role: "PopUpButton".into(), identifier: Some("actions".into()), label: None }),
        secure: false,
        bundle_id: None,
        content: None,
    };
    assert!(target.find(&wrong, None).is_none());
    assert_eq!(target.find(&[wrong.as_slice(), right.as_slice()].concat(), None).map(|node| node.index), Some(4));
}

#[test]
fn a_more_menu_trigger_is_found_in_the_nearest_matching_row() {
    let row = |index| RawNode::new(index, 1, "Cell");
    let menu = |index| RawNode { label: Some("More".into()), ..RawNode::new(index, 2, "PopUpButton") };
    let trigger = |index, y| RawNode { rect: Rect { x: 20.0, y, width: 80.0, height: 20.0 }, ..RawNode::new(index, 3, "Button") };
    let nodes = [row(0), menu(1), trigger(2, 100.0), row(3), menu(4), RawNode { invisible: true, ..trigger(5, 170.0) }, trigger(6, 175.0)];
    let target = NodeTarget {
        role: "Button".into(),
        identifier: None,
        label: None,
        rect: trigger(6, 170.0).rect,
        parent: Some(NodeTargetParent { role: "PopUpButton".into(), identifier: None, label: Some("More".into()) }),
        secure: false,
        bundle_id: None,
        content: None,
    };
    assert_eq!(target.find(&nodes, None).map(|node| node.index), Some(6));
    let first = NodeTarget { rect: trigger(2, 104.0).rect, ..target };
    assert_eq!(first.find(&nodes, None).map(|node| node.index), Some(2));
}

#[test]
fn rectangles_meet_only_where_they_share_some_area() {
    let rect = |x: f64, y: f64, width: f64, height: f64| Rect { x, y, width, height };
    let screen = ViewportSize { width: 100.0, height: 200.0 }.rect();
    let half_out = rect(-20.0, 150.0, 60.0, 100.0);
    assert_eq!(half_out.clip(&screen), rect(0.0, 150.0, 40.0, 50.0));
    assert_eq!(half_out.union(&screen), rect(-20.0, 0.0, 120.0, 250.0));
    let beside = rect(100.0, 0.0, 10.0, 10.0);
    assert!(half_out.overlaps(&screen) && !beside.overlaps(&screen), "a shared edge is no area");
    assert_eq!((screen.area(), beside.clip(&screen).area()), (20_000.0, 0.0));
    assert!(screen.contains(Point { x: 0.0, y: 199.0 }) && !screen.contains(Point { x: 100.0, y: 0.0 }));
}
