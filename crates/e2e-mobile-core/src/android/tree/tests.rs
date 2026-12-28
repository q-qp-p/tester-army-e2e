use super::*;

const PHONE: Display = Display { width: 1080, height: 2400, density_dpi: 420, rotation: 0 };
const WHOLE: Bounds = Bounds { left: 0, top: 0, right: 1080, bottom: 2400 };
const SHOWN: u32 = bits::VISIBLE | bits::ENABLED;

fn node(depth: u32, bits: u32, [left, top, right, bottom]: [i32; 4]) -> Node {
    Node { depth, bits: bits | SHOWN, bounds: Bounds { left, top, right, bottom }, class: Some("android.widget.TextView".into()), ..Node::default() }
}

fn window(kind: u8, layer: i32, package: &str, bounds: Bounds, mut nodes: Vec<Node>) -> Window {
    nodes.iter_mut().for_each(|node| node.package = Some(package.into()));
    Window { id: layer, kind, active: false, layer, bounds, touchable: bounds, title: None, nodes }
}

fn tree(windows: Vec<Window>) -> Tree {
    Tree { display: PHONE, quiet_ms: None, unseen_ms: None, content_hidden: false, windows }
}

fn read(tree: &Tree, interactive_only: bool) -> RawSnapshot {
    let geometry = Geometry::new(tree.display, AndroidCoordinates::Dp);
    snapshot(tree, &geometry, &SnapshotParams { interactive_only, max_depth: None, max_children: None, for_screenshot: None }, &HashMap::new(), 1.0)
}

#[test]
fn dp_divide_by_the_density_and_px_stay() {
    let (dp, px) = (Geometry::new(PHONE, AndroidCoordinates::Dp), Geometry::new(PHONE, AndroidCoordinates::Px));
    let bounds = Bounds { left: 105, top: 210, right: 315, bottom: 1260 };
    assert_eq!((dp.scale(), dp.unit(), dp.rect(bounds)), (2.625, CoordinateUnit::Dp, Rect { x: 40.0, y: 80.0, width: 80.0, height: 400.0 }));
    assert_eq!((px.scale(), px.unit(), px.rect(bounds)), (1.0, CoordinateUnit::Px, Rect { x: 105.0, y: 210.0, width: 210.0, height: 1050.0 }));
    assert_eq!(dp.pixels(Point { x: 40.0, y: 80.0 }), Point { x: 105.0, y: 210.0 });
}

#[test]
fn a_row_that_is_scrolled_out_of_its_list_has_no_height_on_either_side() {
    let px = Geometry::new(PHONE, AndroidCoordinates::Px);
    let row = |top, bottom| px.rect(Bounds { left: 0, top, right: 1080, bottom });
    // The list shows from 210 to 1260, and cuts off the end of a row alone.
    assert_eq!(row(210, 105), Rect { x: 0.0, y: 210.0, width: 1080.0, height: 0.0 }, "above");
    assert_eq!(row(1500, 1260), Rect { x: 0.0, y: 1500.0, width: 1080.0, height: 0.0 }, "below");
}

#[test]
fn a_rotation_and_its_orientation_undo_each_other_on_phones_and_tablets() {
    for (width, height) in [(1080, 2400), (2560, 1600)] {
        for rotation in 0..4 {
            let (width, height) = if rotation % 2 == 0 { (width, height) } else { (height, width) };
            let geometry = Geometry::new(Display { width, height, density_dpi: 420, rotation }, AndroidCoordinates::Dp);
            let upright = matches!(geometry.orientation(), Orientation::Portrait | Orientation::PortraitUpsideDown);
            assert_eq!(upright, height > width, "{width}x{height} at {rotation}");
            assert_eq!(geometry.rotation_for(geometry.orientation()), rotation as usize, "{width}x{height} at {rotation}");
        }
    }
}

#[test]
fn a_prompt_over_an_app_does_not_take_its_place() {
    let app = window(APPLICATION, 1, "dev.app", WHOLE, vec![node(0, 0, [0, 0, 1080, 2400])]);
    let mut prompt = window(APPLICATION, 2, "com.android.permissioncontroller", WHOLE, vec![node(0, 0, [0, 900, 1080, 1500])]);
    prompt.active = true;
    let both = read(&tree(vec![prompt.clone(), app]), false);
    assert_eq!(both.app_bundle_id.as_deref(), Some("dev.app"));
    let owners: Vec<_> = both.nodes.iter().map(|node| node.bundle_id.as_deref()).collect();
    assert_eq!(owners, [None, Some("com.android.permissioncontroller")], "the app's window comes first and needs no name");
    assert_eq!(read(&tree(vec![prompt]), false).app_bundle_id.as_deref(), Some("com.android.permissioncontroller"));
}

#[test]
fn a_tap_reaches_what_nothing_covers() {
    let button = |order: u16, bounds: [i32; 4]| Node { drawing_order: order, ..node(1, bits::CLICKABLE, bounds) };
    let app = window(
        APPLICATION,
        1,
        "dev.app",
        WHOLE,
        vec![
            node(0, 0, [0, 0, 1080, 2400]),
            // Under the footer, which is listed first but drawn last.
            button(2, [0, 2200, 1080, 2400]),
            button(1, [0, 2250, 1080, 2350]),
            // A label in its own button is not covered by it.
            button(1, [0, 1000, 1080, 1100]),
            node(2, 0, [100, 1020, 400, 1080]),
            // Under the keyboard's keys, and beside them where the keyboard's window lets touches through.
            button(1, [0, 1700, 1080, 1800]),
            button(1, [0, 1400, 1080, 1500]),
            // Scrolled off the screen.
            button(1, [0, 2390, 1080, 2500]),
        ],
    );
    let mut keyboard = window(INPUT_METHOD, 2, "ime", WHOLE, Vec::new());
    keyboard.touchable = Bounds { left: 0, top: 1600, right: 1080, bottom: 2100 };
    let read = read(&tree(vec![app, keyboard]), false);
    assert_eq!(read.nodes.iter().map(|node| node.hittable).collect::<Vec<_>>(), [true, true, false, true, true, false, true, false]);
    let through = read.nodes.iter().filter(|node| node.touchable == Some(false)).map(|node| node.index);
    assert_eq!(through.collect::<Vec<_>>(), [0, 4], "what takes no click lets a touch through");
    let KeyboardInfo::Visible { frame } = read.keyboard else { panic!("{:?}", read.keyboard) };
    assert_eq!((frame.y, frame.height), (1600.0 / 2.625, 500.0 / 2.625));
}

#[test]
fn a_keyboard_that_slid_out_is_absent_although_its_window_stays() {
    let mut keyboard = window(INPUT_METHOD, 2, "ime", WHOLE, vec![node(0, 0, [0, 2400, 1080, 3200])]);
    keyboard.touchable = Bounds { left: 0, top: 2400, right: 1080, bottom: 3200 };
    assert_eq!(read(&tree(vec![keyboard]), false).keyboard, KeyboardInfo::Absent);
    assert_eq!(read(&tree(Vec::new()), false).keyboard, KeyboardInfo::Unknown);
}

#[test]
fn a_field_shows_its_value_unless_it_is_a_hint_or_a_secret() {
    let field = |bits: u32, text: &str| Node { text: Some(text.into()), hint: Some("Email".into()), ..node(0, bits | bits::EDITABLE, [0, 0, 100, 100]) };
    let values = [field(0, "a@b.c"), field(bits::HINT_SHOWING, "Email"), field(bits::PASSWORD, "hunter2")].map(|field| {
        let read = read(&tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, vec![field])]), false);
        (read.nodes[0].value.clone(), read.nodes[0].secure)
    });
    assert_eq!(values, [(Some("a@b.c".into()), false), (None, false), (None, true)]);

    // Android calls a field that is disabled or read-only not editable.
    let locked = |class: &str| Node { class: Some(class.into()), text: Some("Locked".into()), ..node(0, 0, [0, 0, 100, 100]) };
    let locked = ["android.widget.EditText", "android.widget.AutoCompleteTextView", "android.widget.TextView"].map(locked);
    let nodes = read(&tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, locked.into())]), false).nodes;
    assert_eq!(nodes.iter().map(|node| node.value.as_deref()).collect::<Vec<_>>(), [Some("Locked"), Some("Locked"), None]);
}

/// The tabs of react-native-tab-view, which draws each label twice and fades one of them out, and the page beside the open one.
#[test]
fn what_the_user_sees_nothing_of_is_left_out() {
    let named = |name: &str, node: Node| Node { text: Some(name.into()), ..node };
    let unseen = |node: Node| Node { bits: node.bits & !bits::VISIBLE, ..node };
    let nodes = vec![
        unseen(node(0, 0, [0, 0, 1080, 2400])),
        named("tab", node(1, bits::CLICKABLE, [0, 0, 540, 100])),
        named("Article", node(2, 0, [0, 0, 540, 100])),
        unseen(node(2, 0, [0, 0, 540, 100])),
        named("Article", unseen(node(3, 0, [0, 0, 540, 100]))),
        named("pager", unseen(node(1, 0, [0, 100, 1080, 2400]))),
        named("page", unseen(node(2, bits::CLICKABLE, [1080, 100, 1080, 2400]))),
        named("open page", node(2, bits::CLICKABLE, [0, 100, 1080, 2400])),
        named("later page", unseen(node(2, 0, [1080, 100, 1080, 2400]))),
    ];
    let hidden = window(APPLICATION, 2, "dev.app", WHOLE, vec![unseen(node(0, 0, [0, 0, 1080, 2400])), unseen(node(1, 0, [0, 0, 1080, 2400]))]);
    let shown = tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, nodes), hidden]);
    let read = |interactive_only| {
        let nodes = read(&shown, interactive_only).nodes;
        nodes.into_iter().map(|node| (node.index, node.depth, node.label.unwrap_or_default())).collect::<Vec<_>>()
    };
    let row = |index, depth, label: &str| (index, depth, label.to_owned());
    assert_eq!(read(false), [row(0, 0, ""), row(1, 1, "tab"), row(2, 2, "Article"), row(3, 1, "pager"), row(4, 2, "open page"), row(5, 0, "")]);
    assert_eq!(read(true), [row(0, 0, "tab"), row(1, 0, "open page")]);
}

/// Android calls what is all under the keyboard invisible as well.
#[test]
fn what_is_under_the_keyboard_stays_as_hidden() {
    let unseen = |top: i32, bottom: i32| Node { bits: bits::ENABLED, ..node(1, 0, [0, top, 1080, bottom]) };
    let app = window(APPLICATION, 1, "dev.app", WHOLE, vec![node(0, 0, [0, 0, 1080, 2400]), unseen(200, 300), unseen(1700, 1800), unseen(1700, 1600)]);
    let mut keyboard = window(INPUT_METHOD, 2, "ime", WHOLE, Vec::new());
    keyboard.touchable = Bounds { left: 0, top: 1600, right: 1080, bottom: 2400 };
    let nodes = read(&tree(vec![app, keyboard]), false).nodes;
    assert_eq!(nodes.iter().map(|node| (node.rect.y, node.invisible)).collect::<Vec<_>>(), [(0.0, false), (1700.0 / 2.625, true)]);
}

/// The header of a profile in Bluesky, which has a second Follow button that fades in on a scroll.
#[test]
fn an_icon_in_a_faded_button_does_not_bring_the_button_back() {
    let follow = |bits: u32, top: i32| Node { bits, resource_id: Some("followBtn".into()), ..node(1, 0, [700, top, 950, top + 90]) };
    let icon = |depth: u32, class: &str, top: i32| Node { class: Some(format!("com.horcrux.svg.{class}")), ..node(depth, 0, [720, top, 760, top + 40]) };
    let group = |top: i32| Node { bits: bits::ENABLED, ..icon(3, "GroupView", top) };
    let empty = |node: Node| Node { bounds: Bounds { right: node.bounds.left, ..node.bounds }, ..node };
    let button = |bits: u32, top: i32| [follow(bits, top), icon(2, "SvgView", top), empty(group(top)), icon(4, "PathView", top)];
    let nodes = [vec![node(0, 0, [0, 0, 1080, 2400])], button(bits::ENABLED, 150).to_vec(), button(SHOWN, 420).to_vec()].concat();
    let read = read(&hide_faded_drawings(tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, nodes)])), false);
    assert_eq!(read.nodes.iter().map(|node| (node.depth, node.rect.y)).collect::<Vec<_>>(), [(0, 0.0), (1, 160.0), (2, 160.0), (3, 160.0), (4, 160.0)]);
}

#[test]
fn interactive_nodes_hang_under_the_nearest_one_kept() {
    let nodes = vec![
        node(0, 0, [0, 0, 1080, 2400]),
        node(1, bits::SCROLLABLE, [0, 0, 1080, 2400]),
        node(2, 0, [0, 0, 1080, 100]),
        node(3, bits::CLICKABLE, [0, 0, 1080, 100]),
        node(4, 0, [0, 0, 500, 100]),
        node(1, bits::EDITABLE, [0, 200, 1080, 300]),
    ];
    let read = read(&tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, nodes)]), true);
    assert_eq!(read.nodes.iter().map(|node| (node.index, node.depth)).collect::<Vec<_>>(), [(0, 0), (1, 1), (2, 0)]);
}

#[test]
fn a_control_named_by_its_content_keeps_it_among_the_interactive_nodes() {
    const ROW: [i32; 4] = [0, 0, 1080, 100];
    let view = |depth, bits| Node { class: Some("android.view.View".into()), ..node(depth, bits, ROW) };
    let text = |depth, text: &str| Node { text: Some(text.into()), ..node(depth, 0, ROW) };
    let button = |description: Option<&str>| Node {
        class: Some("android.widget.Button".into()),
        description: description.map(Into::into),
        ..node(1, bits::CLICKABLE, ROW)
    };
    let tab = Node { role_description: Some("Tab".into()), ..view(1, bits::SELECTED) };
    let menu = Node { role_description: Some("Menu".into()), ..view(1, bits::FOCUSABLE) };
    let hidden = Node { bits: bits::ENABLED, ..view(2, 0) };
    let controls = vec![button(None), view(2, 0), text(3, "Save"), tab, text(2, "Home"), hidden, text(3, "Draft")];
    let others = vec![button(Some("Close")), text(2, "x"), view(1, bits::CLICKABLE), text(2, "Card"), menu, text(2, "Open")];
    let nodes = [vec![view(0, bits::SCROLLABLE)], controls, others].concat();
    let labels = |interactive_only| {
        let read = read(&tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, nodes.clone())]), interactive_only);
        read.nodes.into_iter().map(|node| (node.depth, node.role, node.label)).collect::<Vec<_>>()
    };
    let (full, interactive) = (labels(false), labels(true));
    assert_eq!(interactive[..6], full[..6]);
    assert_eq!(
        interactive[6..],
        [8, 10, 12].map(|at| full[at].clone()),
        "no hidden part of a control, a control with a name, and a view with no role that its content names"
    );
}

#[test]
fn a_tree_with_children_left_out_or_no_answer_is_truncated() {
    let partial = window(APPLICATION, 1, "dev.app", WHOLE, vec![node(0, bits::PARTIAL, [0, 0, 1080, 2400])]);
    assert!(read(&tree(vec![partial]), false).truncated);
    let silent = read(&tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, Vec::new())]), false);
    assert!(silent.truncated && !silent.warnings.is_empty());
    let app = window(APPLICATION, 1, "dev.app", WHOLE, vec![node(0, 0, [0, 0, 1080, 2400])]);
    let keyboard = window(INPUT_METHOD, 2, "ime", WHOLE, vec![node(0, bits::PARTIAL, [0, 1600, 1080, 2400])]);
    assert!(!read(&tree(vec![app, keyboard]), false).truncated, "keys that come and go are no part of the app");
}

#[test]
fn a_bar_that_answers_does_not_stand_in_for_the_app_that_does_not() {
    let bar = window(3, 5, "com.android.systemui", WHOLE, vec![node(0, 0, [0, 0, 1080, 63])]);
    let app = |active, nodes| Window { active, ..window(APPLICATION, 1, "dev.app", WHOLE, nodes) };
    let shown = || vec![node(0, 0, [0, 0, 1080, 2400])];
    let told = |windows: Vec<Window>| {
        let tree = tree(windows);
        (read(&tree, false).truncated, unanswered(&tree).is_some())
    };
    assert_eq!(told(vec![app(true, vec![]), bar.clone()]), (true, true));
    assert_eq!(told(vec![bar.clone()]), (true, false), "no app is up that could have answered");
    assert_eq!(told(vec![app(true, shown()), bar.clone()]), (false, false));
    let dialog = Window { active: true, ..window(APPLICATION, 2, "dev.app", WHOLE, shown()) };
    assert_eq!(told(vec![app(false, vec![]), dialog, bar.clone()]), (true, false), "the app behind a dialog can be seen too");
    let other = Window { active: false, ..window(APPLICATION, 2, "dev.other", WHOLE, shown()) };
    assert_eq!(told(vec![app(true, vec![]), other, bar.clone()]), (true, true), "a split-screen neighbor does not stand in for the active app");
    let lock_screen = Window { active: true, ..bar };
    assert_eq!(told(vec![lock_screen]), (false, false));
}

fn answered(ids: &[&str], action: AlertAction) -> Option<String> {
    let nodes: Vec<RawNode> = (0..)
        .zip(ids)
        .map(|(index, id)| RawNode {
            identifier: Some((*id).into()),
            enabled: true,
            rect: Rect { x: 0.0, y: 0.0, width: 10.0, height: 10.0 },
            ..RawNode::new(index, 0, "android.widget.Button")
        })
        .collect();
    alert_button(&nodes, action).and_then(|node| node.identifier.clone())
}

#[test]
fn an_alert_is_answered_with_the_button_that_means_it() {
    use AlertAction::{Accept, Dismiss};
    const ASKS: &str = "com.android.permissioncontroller:id/";
    let ids = |names: &[&str]| names.iter().map(|name| format!("{ASKS}{name}")).collect::<Vec<_>>();
    let prompt = ids(&["permission_message", "permission_allow_foreground_only_button", "permission_allow_one_time_button", "permission_deny_button"]);
    let prompt: Vec<&str> = prompt.iter().map(String::as_str).collect();
    assert_eq!(answered(&prompt, Accept), Some(format!("{ASKS}permission_allow_foreground_only_button")));
    assert_eq!(answered(&prompt, Dismiss), Some(format!("{ASKS}permission_deny_button")));

    // What Android asks of an app that has some photos already, or the location only while it is open.
    for refuses in ["permission_dont_allow_more_selected_button", "permission_no_upgrade_button", "permission_no_upgrade_and_dont_ask_again_button"] {
        let only = ids(&["permission_message", refuses]);
        assert_eq!(answered(&only.iter().map(String::as_str).collect::<Vec<_>>(), Dismiss), Some(format!("{ASKS}{refuses}")));
    }

    let dialog = ["android:id/button2", "android:id/button1"];
    assert_eq!((answered(&dialog, Accept), answered(&dialog, Dismiss)), (Some("android:id/button1".into()), Some("android:id/button2".into())));
    assert_eq!(answered(&["android:id/button1"], Dismiss).as_deref(), Some("android:id/button1"), "a dialog with one button");
    assert_eq!(answered(&["android:id/aerr_restart", "android:id/aerr_close"], Dismiss).as_deref(), Some("android:id/aerr_close"));
    // An app may name a button of its own like one of the system's.
    assert_eq!(answered(&["dev.app:id/permission_allow_button"], Accept), None);
}

#[test]
fn a_compose_control_takes_the_class_of_its_role() {
    let view = |depth, bits, bounds| Node { class: Some("android.view.View".into()), ..node(depth, bits, bounds) };
    let role = |depth, bounds| Node { class: Some("android.widget.CheckBox".into()), ..node(depth, 0, bounds) };
    let text = |depth| Node { text: Some("Accept terms".into()), ..node(depth, 0, [100, 0, 500, 100]) };
    let folded = |nodes: Vec<Node>| read(&fold_roles(tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, nodes)])), false).nodes;
    const ROW: [i32; 4] = [0, 0, 1080, 100];
    const BOX: [i32; 4] = [0, 0, 100, 100];
    let row = view(1, bits::CLICKABLE | bits::CHECKABLE | bits::CHECKED, ROW);

    let nodes = folded(vec![view(0, 0, [0, 0, 1080, 2400]), row.clone(), role(2, BOX), text(2), row.clone(), text(2), role(2, BOX)]);
    let read: Vec<_> = nodes.iter().map(|node| (node.index, node.depth, node.role.as_str(), node.checked, node.label.as_deref())).collect();
    let (control, label) = ("android.widget.CheckBox", "android.widget.TextView");
    let checked = Some(Checked::State(true));
    assert_eq!(
        read,
        [
            (0, 0, "android.view.View", None, None),
            (1, 1, control, checked, None),
            (2, 2, label, None, Some("Accept terms")),
            (3, 1, control, checked, None),
            (4, 2, label, None, Some("Accept terms")),
        ]
    );

    // A segment whose neighbour covers its edge, and a switch and a tab, whose role is in words.
    let words = |words: &str| Node { class: Some("android.view.View".into()), role_description: Some(words.into()), ..role(2, ROW) };
    let nodes = folded(vec![
        view(0, 0, [0, 0, 1080, 2400]),
        view(1, bits::CHECKABLE, [97, 0, 180, 100]),
        Node { class: Some("android.widget.RadioButton".into()), ..role(2, [96, 10, 181, 90]) },
        row.clone(),
        words("Switch"),
        view(1, bits::CLICKABLE, ROW),
        words("Tab"),
        view(1, bits::SELECTED, ROW),
        words("Tab"),
    ]);
    let read: Vec<_> = nodes[1..].iter().map(|node| (node.role.as_str(), node.role_description.as_deref())).collect();
    let tab = ("android.view.View", Some("Tab"));
    assert_eq!(read, [("android.widget.RadioButton", None), ("android.view.View", Some("Switch")), tab, tab]);

    // A control of its own, in a container that is one too or only looks like it.
    for (why, container, children) in [
        ("the container takes no input", view(1, 0, ROW), vec![role(2, BOX)]),
        ("the container is a native one", Node { class: Some("android.widget.LinearLayout".into()), ..row.clone() }, vec![role(2, BOX)]),
        ("another class", row.clone(), vec![Node { class: Some("android.widget.ImageView".into()), ..role(2, BOX) }]),
        ("it takes input", row.clone(), vec![Node { bits: SHOWN | bits::CHECKABLE, ..role(2, BOX) }]),
        ("it takes text", row.clone(), vec![Node { bits: SHOWN | bits::EDITABLE, ..role(2, BOX) }]),
        ("it is hidden", row.clone(), vec![Node { bits: bits::ENABLED, ..role(2, BOX) }]),
        ("it has a text", row.clone(), vec![Node { text: Some("On".into()), ..role(2, BOX) }]),
        ("it has a description", row.clone(), vec![Node { description: Some("On".into()), ..role(2, BOX) }]),
        ("it has a state", row.clone(), vec![Node { state: Some("40 percent".into()), ..role(2, BOX) }]),
        ("it is selected", row.clone(), vec![Node { bits: SHOWN | bits::SELECTED, ..role(2, BOX) }]),
        ("it has an id", row.clone(), vec![Node { resource_id: Some("box".into()), ..role(2, BOX) }]),
        ("it has a child", row.clone(), vec![role(2, BOX), text(3)]),
        ("it is beside the container", row.clone(), vec![role(2, [0, 100, 100, 200])]),
        ("there are two", row.clone(), vec![role(2, BOX), role(2, BOX)]),
        ("it is no direct child", row.clone(), vec![view(2, 0, ROW), role(3, BOX)]),
    ] {
        let nodes = [vec![view(0, 0, [0, 0, 1080, 2400]), container], children].concat();
        let classes: Vec<_> = nodes.iter().filter(|node| node.has(bits::VISIBLE)).map(|node| node.class.clone().unwrap()).collect();
        assert_eq!(folded(nodes).iter().map(|node| node.role.clone()).collect::<Vec<_>>(), classes, "{why}");
    }
}
