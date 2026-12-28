use super::*;

/// Writes what the Java side writes.
#[derive(Default)]
pub struct Wire(pub Vec<u8>);

impl Wire {
    pub fn int(mut self, value: i32) -> Self {
        self.0.extend_from_slice(&value.to_be_bytes());
        self
    }

    pub fn byte(mut self, value: u8) -> Self {
        self.0.push(value);
        self
    }

    pub fn short(mut self, value: u16) -> Self {
        self.0.extend_from_slice(&value.to_be_bytes());
        self
    }

    pub fn text(self, value: &str) -> Self {
        let mut next = self.short(Reader::NEW).int(value.len() as i32);
        next.0.extend_from_slice(value.as_bytes());
        next
    }

    fn ints(self, values: [i32; 4]) -> Self {
        values.into_iter().fold(self, Self::int)
    }

    fn nulls(self, count: usize) -> Self {
        (0..count).fold(self, |wire, _| wire.short(Reader::NULL))
    }
}

#[test]
fn a_request_is_length_id_operation_and_arguments() {
    let arguments = Arguments::default().int(-2).float(1.5).flag(true).text("é");
    let expected = [&[0, 0, 0, 16, 0, 0, 1, 2, 9][..], &[255, 255, 255, 254], &[0x3f, 0xc0, 0, 0], &[1], "é".as_bytes()].concat();
    assert_eq!(request(0x102, Operation::SetText, &arguments), expected);
}

#[test]
fn a_reply_is_read_once_all_of_it_arrived() {
    let whole = [&[0, 0, 0, 8, 0, 0, 0, 5, 3, 1][..], b"no", &[0, 0]].concat();
    for part in 0..12 {
        assert_eq!(reply(&whole[..part]).unwrap(), None);
    }
    let refused = Reply { id: 5, delivered: true, outcome: Err((Refusal::NoField, "no".into())) };
    assert_eq!(reply(&whole).unwrap(), Some((refused, 12)));
    assert!(reply(&[0xff; 4]).is_err(), "a length no reply has");
}

/// Two windows: one whose root has two children, the second with text the first already sent, and one that did not answer.
fn tree() -> Vec<u8> {
    let node = |wire: Wire, bits: u32, bounds: [i32; 4]| wire.int(bits as i32).int(-2).ints(bounds).short(0);
    let mut wire = Wire::default().ints([1080, 2400, 420, 0]).int(12).int(-1).byte(1).short(2);
    wire = wire.int(7).byte(1).byte(1).int(3).ints([0, 0, 1080, 2400]).ints([0, 0, 1080, 2400]).text("App").byte(1);
    wire = node(wire, bits::VISIBLE, [0, 0, 1080, 2400]).text("android.view.View").text("dev.app").nulls(4).short(2);
    wire = node(wire, bits::VISIBLE | bits::EXTRAS, [0, 0, 10, 10]).short(1).short(2).nulls(1).text("Zażółć").nulls(2);
    wire = wire.nulls(1).text("on").byte(1).text("Archive").short(0);
    wire = node(wire, 0, [0, 10, 10, 20]).short(1).short(2).nulls(1).short(3).nulls(2).short(0);
    wire.int(8).byte(3).byte(0).int(4).ints([0, 0, 1080, 63]).ints([0; 4]).nulls(1).byte(0).0
}

#[test]
fn a_tree_is_read_with_its_depths_and_repeated_strings() {
    let bytes = tree();
    let mut reader = Reader::new(&bytes);
    let tree = reader.tree().unwrap();
    assert!(reader.bytes.is_empty());
    assert_eq!((tree.quiet_ms, tree.unseen_ms, tree.content_hidden), (Some(12), None, true));
    let [app, silent] = &tree.windows[..] else { panic!("two windows") };
    assert_eq!((app.id, app.active, app.title.as_deref(), silent.nodes.len()), (7, true, Some("App"), 0));
    let read: Vec<_> = app.nodes.iter().map(|node| (node.depth, node.class.as_deref(), node.package.as_deref(), node.text.as_deref())).collect();
    let (view, package) = (Some("android.view.View"), Some("dev.app"));
    assert_eq!(read, [(0, view, package, None), (1, view, package, Some("Zażółć")), (1, view, package, Some("Zażółć"))]);
    assert_eq!(app.nodes[2].view, 0xffff_fffe);
    assert_eq!((app.nodes[1].state.as_deref(), &app.nodes[1].actions[..]), (Some("on"), &["Archive".to_owned()][..]));
}

#[test]
fn an_answer_cut_off_anywhere_is_an_error() {
    let bytes = tree();
    for length in 0..bytes.len() {
        assert!(Reader::new(&bytes[..length]).tree().is_err(), "{length} bytes");
    }
    assert!(Reader::new(&[0, 9]).text().is_err(), "a string that was never sent");
}

/// The constants of `Core.java` and `Refusal.java`, which nothing else compares with these.
#[test]
fn both_sides_number_the_operations_and_refusals_alike() {
    let read =
        |file: &str| std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("android-server/java/dev/e2e/android").join(file)).unwrap();
    let number = |source: &str, name: &str| {
        let from = source.find(&format!(" {name} = ")).unwrap_or_else(|| panic!("{name} is not in the Java source")) + name.len() + 4;
        source[from..].chars().take_while(char::is_ascii_digit).collect::<String>().parse::<u8>().unwrap()
    };
    use Operation::*;
    let core = read("Core.java");
    let operations = [
        ("HELLO", Hello),
        ("TREE", Tree),
        ("TOUCH", Touch),
        ("DRAG", Drag),
        ("HOVER", Hover),
        ("KEY", Key),
        ("TYPE", Type),
        ("FOCUS", Focus),
        ("SET_TEXT", SetText),
        ("PASTE", Paste),
        ("SHOT", Shot),
        ("SETTLE", Settle),
        ("CLIP_GET", ReadClipboard),
        ("CLIP_SET", WriteClipboard),
        ("LOCK_STATE", LockState),
        ("LOCALE_GET", ReadLocale),
        ("LOCALE_SET", WriteLocale),
        ("FOREGROUND", Foreground),
        ("APP", App),
        ("APPS", Apps),
        ("PERMISSIONS", Permissions),
        ("KEYBOARD", Keyboard),
        ("NEWEST_APP", NewestApp),
        ("HAS_CRASHED", HasCrashed),
    ];
    for (name, operation) in operations {
        assert_eq!(number(&core, name), operation as u8, "{name}");
    }
    let refusal = read("Refusal.java");
    let refusals = [
        ("FAILED", Refusal::Failed),
        ("NOT_INSTALLED", Refusal::NotInstalled),
        ("NO_FIELD", Refusal::NoField),
        ("TEXT_REFUSED", Refusal::TextRefused),
        ("UNSPELLABLE", Refusal::Unspellable),
    ];
    for (name, expected) in refusals {
        assert_eq!(Refusal::from_status(number(&refusal, name)), expected, "{name}");
    }
}
