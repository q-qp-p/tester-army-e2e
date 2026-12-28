//! The accessibility tree, read from the Mac.
//!
//! CoreSimulator passes accessibility requests on to a bridge inside the simulator. One attribute of an app,
//! `AXPAttributeUserTestingSnapshot`, makes the bridge take XCTest's own snapshot, so one request answers the whole tree
//! and nothing has to be installed or started on the simulator.

use super::device::{Device, SERVICE_STARTS, TICK, process_name};
use super::objc::*;
use super::tree::{Element, KEYBOARD_WINDOW, MAX_OVERFLOW_PROBES, Modals, element_kind, kind, overflow_candidates, proves_overflow, shows_what_is_behind};
use crate::call::Call;
use crate::types::*;
use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Imp, Method, Sel};
use objc2::{msg_send, sel};
use objc2_foundation::{NSArray, NSNumber, NSPoint, NSRect, NSString, NSValue};
use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Mutex, Once, PoisonError};
use std::time::{Duration, Instant};

const FRAMEWORK: &str = "/System/Library/PrivateFrameworks/AccessibilityPlatformTranslation.framework/AccessibilityPlatformTranslation";

/// `AXPTranslatorRequest.requestType`. Type 11 crashes the bridge on iOS, so nothing may send it.
mod request {
    pub const APPLICATION: u64 = 1;
    pub const ATTRIBUTE: u64 = 2;
    pub const FRONTMOST: u64 = 4;
}
const USER_TESTING_SNAPSHOT: u64 = 52;

/// XCTest's attribute numbers. Bulk snapshots omit visibility because UIKit hit-tests every element, which takes
/// seconds on a long list; `VISIBLE_POINT` is queried only for bounded scroll-overflow candidates.
mod attribute {
    pub const LABEL: i64 = 2001;
    pub const FRAME: i64 = 2003;
    pub const TRAITS: i64 = 2004;
    pub const VALUE: i64 = 2006;
    pub const ACTIVATION_POINT: i64 = 2007;
    pub const VISIBLE_POINT: i64 = 2062;
    pub const CHILDREN: i64 = 5001;
    pub const BASE_TYPE: i64 = 5004;
    pub const IDENTIFIER: i64 = 5019;
    /// Whether the app presents, pushes, or switches to a view controller, or goes back from one. Every element says the same.
    pub const IN_TRANSITION: i64 = 5028;
    pub const PLACEHOLDER: i64 = 5043;
    /// Where the element is in the app's memory, which tells it from another that looks the same.
    pub const ADDRESS: i64 = 5046;
    pub const AUTOMATION_TYPE: i64 = 5058;
    pub const ALL: [i64; 11] = [ADDRESS, AUTOMATION_TYPE, BASE_TYPE, LABEL, VALUE, IDENTIFIER, FRAME, ACTIVATION_POINT, TRAITS, PLACEHOLDER, IN_TRANSITION];
}

/// UIKit builds an element for every row of a table, on screen or not, so a very long list needs an end.
const MAX_CHILDREN: u32 = 1000;
const MAX_DEPTH: u32 = 250;

/// How deep web pages and widgets inside one another are followed.
const MAX_NESTING: u32 = 4;

/// How long one request may take. The bridge drops some, as while an app launches, and never says so.
const PATIENCE: Duration = Duration::from_secs(10);

/// How long the frontmost app may stay unknown before the bridge is taken for broken.
const BRIDGE_PATIENCE: Duration = Duration::from_secs(2);

/// Shared time budget for optional scroll-overflow visibility probes so a slow probe never discards a read tree.
const OVERFLOW_BUDGET: Duration = Duration::from_millis(250);

/// How long a probed overflow result is reused for an unchanged layout before asking UIKit again.
const OVERFLOW_CACHE_TTL: Duration = Duration::from_secs(1);

pub struct Accessibility {
    device: Device,
    keys: Keys,
    /// The bridge was ended once on this boot. If that did not help, another time will not either.
    restarted: bool,
    modals: Modals,
    /// The layout that was last probed with every answer in time, when it was probed, and the scrollers that overflow in
    /// it. A screen that is read again right away as it was is not probed again.
    overflow_cache: Mutex<Option<(u64, Instant, Vec<usize>)>>,
}

struct Keys {
    attributes: Retained<NSString>,
    children: Retained<NSString>,
    element: Retained<NSString>,
}

pub struct App {
    element: Id,
    pub pid: i32,
}

pub struct Elements {
    pub list: Vec<Element>,
    /// Some element had more children, or was deeper, than was read.
    pub truncated: bool,
    pub keyboard_truncated: bool,
}

impl Accessibility {
    pub fn connect(device: &Device) -> Outcome<Self> {
        load(FRAMEWORK)?;
        class(c"AXPTranslatorRequest")?;
        drop_notifications();
        if !responds(device.object(), sel!(sendAccessibilityRequestAsync:completionQueue:completionHandler:)) {
            return Err(DriverFailure::engine("this version of CoreSimulator cannot read the accessibility tree").with_hint("install Xcode 26 or later"));
        }
        let keys = Keys {
            attributes: ns("UIAccessibilitySnapshotKeyAttributes"),
            children: ns("UIAccessibilitySnapshotKeyChildren"),
            element: ns("UIAccessibilitySnapshotKeyElement"),
        };
        Ok(Self { device: device.clone(), keys, restarted: false, modals: Modals::default(), overflow_cache: Mutex::new(None) })
    }

    /// Asks the bridge, and answers `None` when it had nothing to say.
    fn request(&self, kind: u64, attribute: u64, on: Option<&AnyObject>, parameters: &AnyObject, call: &Call) -> Outcome<Option<Id>> {
        call.check()?;
        let (answered, answer) = mpsc::sync_channel::<Shared<Option<Id>>>(1);
        guard("an accessibility request", || {
            let on: *const AnyObject = on.map_or(NIL, |element| std::ptr::from_ref(element).cast_mut());
            let on_answer = RcBlock::new(move |response: *mut AnyObject| {
                let _ = answered.try_send(Shared(unsafe { Retained::retain(response) }));
            });
            unsafe {
                let request: Id = msg_send![class(c"AXPTranslatorRequest")?, requestWithTranslation: on];
                let _: () = msg_send![&*request, setRequestType: kind];
                let _: () = msg_send![&*request, setAttributeType: attribute];
                let _: () = msg_send![&*request, setParameters: parameters];
                let _: () = msg_send![self.device.object(), sendAccessibilityRequestAsync: &*request, completionQueue: queue(), completionHandler: &*on_answer];
            }
            Ok(())
        })?;
        let asked = Instant::now();
        let response = loop {
            match answer.recv_timeout(TICK.min(call.remaining())) {
                Ok(response) => break response.0,
                Err(RecvTimeoutError::Timeout) if asked.elapsed() < PATIENCE => call.check()?,
                Err(_) => break None,
            }
        };
        let Some(response) = response else { return Ok(None) };
        guard("an accessibility answer", || Ok(unsafe { msg_send![&*response, resultData] }))
    }

    /// The app in front, which is SpringBoard on the home screen and under a system alert. `None` while one app gives way to
    /// another.
    pub fn frontmost(&self, call: &Call) -> Outcome<Option<App>> {
        let display = NSNumber::new_u32(0);
        let element = self.request(request::FRONTMOST, 0, None, &dict(&[("displayId", &display)]), call)?;
        let front = element.map(app).transpose()?;
        if front.as_ref().and_then(|app| process_name(app.pid)).is_some_and(|name| serves_the_dock(&name)) {
            return self.device.home_screen()?.map_or(Ok(None), |springboard| self.application(springboard, call));
        }
        Ok(front)
    }

    /// The app in front, waited for.
    pub fn front(&mut self, call: &Call) -> Outcome<App> {
        let started = Instant::now();
        loop {
            if let Some(app) = self.frontmost(call)? {
                return Ok(app);
            }
            self.mend(started, call)?;
            call.wait(Duration::from_millis(50)).map_err(|failure| match failure.code {
                DriverErrorCode::Timeout => {
                    DriverFailure { message: format!("{}: the simulator does not say which app is in front", failure.message), ..failure }
                        .with_hint("restart the simulator")
                }
                _ => failure,
            })?;
        }
    }

    /// Restarts the bridge once it has named no app in front since `silent`, which no launch takes that long for. One that was
    /// asked before SpringBoard was up, as right after a boot, answers nothing until then.
    pub fn mend(&mut self, silent: Instant, call: &Call) -> Outcome<()> {
        if self.restarted || silent.elapsed() <= BRIDGE_PATIENCE {
            return Ok(());
        }
        self.restarted = self.device.end_service("com.apple.CoreSimulator.bridge", "CoreSimulatorBridge", call)?;
        if self.restarted { call.wait(SERVICE_STARTS) } else { Ok(()) }
    }

    /// The app of a process, in front or not. `None` until it answers, which an app does from about its first frame on.
    pub fn application(&self, pid: i32, call: &Call) -> Outcome<Option<App>> {
        let element = self.request(request::APPLICATION, 0, None, &dict(&[("pid", &NSNumber::new_i32(pid))]), call)?;
        Ok(element.map(app).transpose()?.filter(|app| app.pid == pid))
    }

    /// The whole tree of the app, web pages included. `None` when the app did not answer, as when its main thread is busy.
    pub fn elements(&mut self, app: &App, max_children: Option<u32>, call: &Call) -> Outcome<Option<Elements>> {
        let max_children = max_children.unwrap_or(MAX_CHILDREN).clamp(1, 100_000);
        let front = Extent::of_front(process_name(app.pid).as_deref(), max_children);
        let Some(elements) = self.tree(&app.element, front, call)? else { return Ok(None) };
        if front.behind_modals {
            return self.whole(app, elements, front, call).map(Some);
        }
        if !shows_what_is_behind(&elements.list) {
            // A long list that was cut says as much of the presentations. One that was cut above them does not.
            if !elements.keyboard_truncated {
                self.modals.note(app.pid, &elements.list);
            }
            let mut whole = self.whole(app, elements, front, call)?;
            self.modals.stand_in_for_first(app.pid, &mut whole.list);
            return Ok(Some(whole));
        }
        let all = Extent { behind_modals: true, ..front };
        let Some(elements) = self.tree(&app.element, all, call)? else { return Ok(None) };
        let mut whole = self.whole(app, elements, all, call)?;
        self.modals.leave_out_what_is_behind(app.pid, &mut whole.list);
        Ok(Some(whole))
    }

    /// The whole tree, with what is behind a modal screen.
    pub fn everything(&self, app: &App, call: &Call) -> Outcome<Option<Elements>> {
        let all = Extent { max_children: MAX_CHILDREN, behind_modals: true };
        let Some(elements) = self.tree(&app.element, all, call)? else { return Ok(None) };
        self.whole(app, elements, all, call).map(Some)
    }

    fn whole(&self, app: &App, mut elements: Elements, extent: Extent, call: &Call) -> Outcome<Elements> {
        // One tree of references serves both the probes and the pages.
        let has_remote = elements.list.iter().any(is_remote);
        let references = if has_remote { self.references(&app.element, extent, call)? } else { None };
        self.mark_overflows(app, &mut elements.list, references.as_deref(), extent, call)?;
        if has_remote { self.with_remote(references, elements, extent, 0, call) } else { Ok(elements) }
    }

    /// Whether the app answers at all. Its main thread does that, so an app that is held up takes as long as it is.
    pub fn answers(&self, app: &App, call: &Call) -> Outcome<bool> {
        Ok(self.raw_tree(&app.element, &[attribute::BASE_TYPE], 0, Extent { max_children: 1, behind_modals: false }, call)?.is_some())
    }

    fn raw_tree(&self, element: &AnyObject, attributes: &[i64], max_depth: u32, extent: Extent, call: &Call) -> Outcome<Option<Id>> {
        let attributes: Vec<_> = attributes.iter().map(|attribute| NSNumber::new_i64(*attribute)).collect();
        let attributes = NSArray::from_retained_slice(&attributes);
        let depth = NSNumber::new_i32(max_depth as i32);
        // One more than is wanted tells a full list from a cut one.
        let children = NSNumber::new_i32(extent.max_children as i32 + 1);
        let options = dict(&[
            ("attributes", &attributes),
            ("maxDepth", &depth),
            ("maxChildren", &children),
            ("maxArrayCount", &children),
            ("traverseFromParentsToChildren", &number(true)),
            ("snapshotKeyHonorModalViews", &number(!extent.behind_modals)),
        ]);
        self.request(request::ATTRIBUTE, USER_TESTING_SNAPSHOT, Some(element), &dict(&[("parameter", &options)]), call)
    }

    /// The tree with what refers to each element, and what tells the ones of other processes. An element of the tree is no
    /// reference. Only the `children` attribute of its parent has one.
    fn references(&self, from: &AnyObject, extent: Extent, call: &Call) -> Outcome<Option<Id>> {
        self.raw_tree(from, &[attribute::CHILDREN, attribute::AUTOMATION_TYPE], MAX_DEPTH, extent, call)
    }

    fn tree(&self, element: &AnyObject, extent: Extent, call: &Call) -> Outcome<Option<Elements>> {
        let Some(root) = self.raw_tree(element, &attribute::ALL, MAX_DEPTH, extent, call)? else { return Ok(None) };
        guard("reading the accessibility tree", || {
            let mut read = Elements { list: Vec::with_capacity(256), truncated: false, keyboard_truncated: false };
            if let Some(root) = as_dict(&root) {
                self.flatten(root, 0, extent.max_children as usize, false, &mut read);
            }
            Ok(Some(read).filter(|read| !read.list.is_empty()))
        })
    }

    fn flatten(&self, from: &Dict, depth: u32, max_children: usize, in_keyboard: bool, into: &mut Elements) {
        let mut in_keyboard = in_keyboard;
        if let Some(attributes) = from.objectForKey(&self.keys.attributes)
            && let Some(attributes) = as_dict(&attributes)
        {
            let element = element(attributes, depth);
            in_keyboard |= element.class == KEYBOARD_WINDOW || element.kind == kind::KEYBOARD;
            into.list.push(element);
        }
        let children = from.objectForKey(&self.keys.children);
        let children = children.as_ref().and_then(|children| children.downcast_ref::<NSArray>());
        let cut = depth + 1 >= MAX_DEPTH || children.is_some_and(|children| children.len() > max_children);
        into.truncated |= cut;
        into.keyboard_truncated |= cut && (depth <= 1 || in_keyboard);
        let Some(children) = children else { return };
        for child in children.iter().take(max_children) {
            if let Some(child) = as_dict(&child) {
                self.flatten(child, depth + 1, max_children, in_keyboard, into);
            }
        }
    }

    /// Marks the scroll views that do not clip to their bounds: UIKit says where a control outside one's frame can be
    /// seen, if anywhere. `references` is the tree of references when it was read already.
    fn mark_overflows(&self, app: &App, list: &mut [Element], references: Option<&AnyObject>, extent: Extent, call: &Call) -> Outcome<()> {
        let screen = root_screen(list);
        let candidates = overflow_candidates(list, screen);
        if candidates.is_empty() {
            return Ok(());
        }
        let layout = layout_hash(app.pid, list, &candidates);
        let cached =
            self.overflow_cache.lock().unwrap_or_else(PoisonError::into_inner).clone().filter(|(of, at, _)| *of == layout && at.elapsed() < OVERFLOW_CACHE_TTL);
        if let Some((.., overflowing)) = cached {
            for scroller in overflowing {
                if let Some(scroller) = list.get_mut(scroller) {
                    scroller.overflows = true;
                }
            }
            return Ok(());
        }
        let probe_call = call.capped(OVERFLOW_BUDGET);
        let read;
        let references = match references {
            Some(references) => references,
            None => {
                let tree = self.raw_tree(&app.element, &[attribute::CHILDREN], MAX_DEPTH, extent, &probe_call);
                let Some(Some(tree)) = in_budget(tree, call)? else { return Ok(()) };
                read = tree;
                &*read
            }
        };
        let wanted: HashSet<usize> = candidates.iter().flat_map(|(_, descendants)| descendants.iter().copied()).collect();
        let mut by_position: HashMap<usize, Id> = HashMap::with_capacity(wanted.len());
        let mut visited = 0usize;
        guard("reading overflow element references", || {
            if let Some(references) = as_dict(references) {
                self.collect_references(references, extent.max_children as usize, None, &wanted, &mut visited, &mut by_position);
            }
            Ok(())
        })?;
        // The screen changed in between.
        if visited != list.len() {
            return Ok(());
        }
        let mut remaining = MAX_OVERFLOW_PROBES;
        let mut points: HashMap<usize, Option<Point>> = HashMap::with_capacity(by_position.len());
        let (mut overflowing, mut answered) = (Vec::new(), true);
        for (scroller, descendants) in candidates {
            for descendant in descendants {
                let visible = match points.get(&descendant) {
                    Some(probed) => *probed,
                    None => {
                        let Some(reference) = by_position.get(&descendant).filter(|_| remaining > 0) else { continue };
                        remaining -= 1;
                        let Some(probed) = in_budget(self.visible_point(reference, &probe_call), call)? else { return Ok(()) };
                        // A control that cannot be seen is at -1, so no point at all is no answer.
                        answered &= probed.is_some();
                        points.insert(descendant, probed);
                        probed
                    }
                };
                if visible.is_some_and(|visible| proves_overflow(list[scroller].frame, list[descendant].frame, screen, visible)) {
                    list[scroller].overflows = true;
                    overflowing.push(scroller);
                    break;
                }
            }
        }
        if answered {
            *self.overflow_cache.lock().unwrap_or_else(PoisonError::into_inner) = Some((layout, Instant::now(), overflowing));
        }
        Ok(())
    }

    fn collect_references(
        &self,
        from: &Dict,
        max_children: usize,
        self_reference: Option<Id>,
        wanted: &HashSet<usize>,
        cursor: &mut usize,
        into: &mut HashMap<usize, Id>,
    ) {
        let raw_attributes = from.objectForKey(&self.keys.attributes);
        let attributes = raw_attributes.as_deref().and_then(as_dict);
        if attributes.is_some() {
            let position = *cursor;
            *cursor += 1;
            if wanted.contains(&position)
                && let Some(reference) = self_reference
            {
                into.insert(position, reference);
            }
        }
        let Some(children) = from.objectForKey(&self.keys.children) else { return };
        let Some(children) = children.downcast_ref::<NSArray>() else { return };
        let raw_references = attributes.and_then(|attributes| attributes.objectForKey(&NSNumber::new_i64(attribute::CHILDREN)));
        let references = raw_references.as_deref().and_then(|references| references.downcast_ref::<NSArray>());
        for (at, child) in children.iter().take(max_children).enumerate() {
            let Some(child) = as_dict(&child) else { continue };
            let reference = references.filter(|references| at < references.len()).and_then(|references| {
                let entry = references.objectAtIndex(at);
                as_dict(&entry).and_then(|entry| entry.objectForKey(&self.keys.element))
            });
            self.collect_references(child, max_children, reference, wanted, cursor, into);
        }
    }

    fn visible_point(&self, element: &AnyObject, call: &Call) -> Outcome<Option<Point>> {
        let Some(root) = self.raw_tree(element, &[attribute::VISIBLE_POINT], 0, Extent { max_children: 0, behind_modals: false }, call)? else {
            return Ok(None);
        };
        guard("reading an element's visible point", || {
            let raw_attributes = as_dict(&root).and_then(|root| root.objectForKey(&self.keys.attributes));
            let attributes = raw_attributes.as_deref().and_then(as_dict);
            Ok(attributes.and_then(|attributes| attributes.objectForKey(&NSNumber::new_i64(attribute::VISIBLE_POINT))).and_then(|value| point(&value)))
        })
    }

    /// Puts what other processes draw under the elements that stand for it: a page is drawn by WebKit's own process, and its
    /// element has to be asked for its tree in turn.
    /// `references` is the tree of references of what `elements` was read from, or `None` when it did not answer.
    fn with_remote(&self, references: Option<Id>, elements: Elements, extent: Extent, nesting: u32, call: &Call) -> Outcome<Elements> {
        let Some(references) = references else { return Ok(Elements { truncated: true, ..elements }) };
        let mut remotes = Vec::new();
        guard("reading the accessibility tree", || {
            if let Some(references) = as_dict(&references) {
                self.remote_references(references, extent.max_children as usize, &mut remotes);
            }
            Ok(())
        })?;
        // The screen changed in between: the tree without the page is still true.
        // The first element is `from` itself, whose references are of what is under it alone.
        if remotes.len() != elements.list.iter().skip(1).filter(|element| is_remote(element)).count() {
            return Ok(Elements { truncated: true, ..elements });
        }
        let mut remotes = remotes.into_iter();
        let mut whole = Elements { list: Vec::with_capacity(elements.list.len() + 128), ..elements };
        let mut web: Option<u32> = None;
        for (at, element) in elements.list.into_iter().enumerate() {
            web = web.filter(|depth| element.depth > *depth).or((element.kind == kind::WEB_VIEW).then_some(element.depth));
            let (host, is_remote) = (element.frame, at > 0 && is_remote(&element));
            let depth = element.depth;
            whole.list.push(element);
            let Some(reference) = is_remote.then(|| remotes.next()).flatten() else { continue };
            let Some(mut inner) = self.tree(&reference, extent, call)? else {
                whole.truncated |= !process_name(process_of(&reference)?).is_some_and(|name| draws_drags(&name));
                continue;
            };
            // WebKit reports where its elements are on the screen, but only from its second answer on: in the first, the page
            // starts at zero. So does one that is scrolled just so far, and that one stays there.
            let unplaced =
                |inner: &Elements| (host.x, host.y) != (0.0, 0.0) && inner.list.get(2).is_some_and(|page| (page.frame.x, page.frame.y) == (0.0, 0.0));
            for _ in 0..3 {
                if web.is_none() || !unplaced(&inner) {
                    break;
                }
                call.wait(Duration::from_millis(30))?;
                if let Some(again) = self.tree(&reference, extent, call)? {
                    inner = again;
                }
            }
            if inner.list.iter().skip(1).any(self::is_remote) {
                inner = if nesting < MAX_NESTING {
                    let references = self.references(&reference, extent, call)?;
                    self.with_remote(references, inner, extent, nesting + 1, call)?
                } else {
                    Elements { truncated: true, ..inner }
                };
            }
            // Other processes report where their elements are in their own window.
            let own_window = web.is_none() && inner.list.first().is_some_and(|root| root.frame.x == 0.0 && root.frame.y == 0.0);
            let (dx, dy) = if own_window { (host.x, host.y) } else { (0.0, 0.0) };
            whole.truncated |= inner.truncated;
            whole.list.extend(inner.list.into_iter().skip(1).map(|mut element| {
                element.depth += depth;
                element.frame.x += dx;
                element.frame.y += dy;
                element
            }));
        }
        Ok(whole)
    }

    /// References to the elements of other processes, in the order `flatten` lists them.
    fn remote_references(&self, from: &Dict, max_children: usize, into: &mut Vec<Id>) {
        let Some(children) = from.objectForKey(&self.keys.children) else { return };
        let Some(children) = children.downcast_ref::<NSArray>() else { return };
        let references = from.objectForKey(&self.keys.attributes);
        let references = references.as_deref().and_then(as_dict).and_then(|attributes| attributes.objectForKey(&NSNumber::new_i64(attribute::CHILDREN)));
        let references = references.as_deref().and_then(|references| references.downcast_ref::<NSArray>());
        for (at, child) in children.iter().take(max_children).enumerate() {
            let Some(child) = as_dict(&child) else { continue };
            let automation = child.objectForKey(&self.keys.attributes);
            let automation =
                automation.as_deref().and_then(as_dict).and_then(|attributes| attributes.objectForKey(&NSNumber::new_i64(attribute::AUTOMATION_TYPE)));
            if automation.is_some_and(|automation| element_kind(whole(&automation) as u16, 0, "") == kind::REMOTE)
                && let Some(references) = references.filter(|references| at < references.len())
                && let Some(reference) = as_dict(&references.objectAtIndex(at)).and_then(|reference| reference.objectForKey(&self.keys.element))
            {
                into.push(reference);
            }
            self.remote_references(child, max_children, into);
        }
    }
}

/// Makes this process drop what a simulator reports on its own, such as that another app came to the front.
///
/// CoreSimulator passes each report to `AXPTranslator`, which queues it for the main thread. Node never runs that queue, so
/// every report would stay for good, with its data and the Mach voucher it came with: one more port for each app that is
/// launched. Nothing here reads them, and neither framework has a switch for them.
///
/// The class belongs to the whole process, so this happens once, and holds for as long as the process runs.
fn drop_notifications() {
    static DROPPED: Once = Once::new();
    extern "C-unwind" fn ignore(_: &AnyObject, _: Sel, _: u64, _: *mut AnyObject, _: *mut AnyObject) {}
    DROPPED.call_once(|| {
        let Ok(translator) = class(c"AXPTranslator") else { return };
        // A version whose method is gone, or takes something else, keeps what it has: a leak is better than a crash.
        let Some(handler) = translator.instance_method(sel!(handleNotification:data:associatedObject:)).filter(|method| takes_a_notification(method)) else {
            return;
        };
        // SAFETY: `ignore` takes what the method was just seen to take, an integer and two objects, and answers nothing.
        unsafe {
            let ignore: Imp = std::mem::transmute(ignore as extern "C-unwind" fn(&AnyObject, Sel, u64, *mut AnyObject, *mut AnyObject));
            handler.set_implementation(ignore);
        }
    });
}

/// Whether a method takes an unsigned 64-bit integer and two objects, and answers nothing.
fn takes_a_notification(method: &Method) -> bool {
    let takes = [c"@", c":", c"Q", c"@", c"@"];
    *method.return_type() == *c"v"
        && method.arguments_count() == takes.len()
        && takes.iter().enumerate().all(|(at, wanted)| method.argument_type(at).is_some_and(|given| *given == **wanted))
}

/// How much of an app a read takes in.
#[derive(Clone, Copy)]
struct Extent {
    max_children: u32,
    /// Whether to list the screens that VoiceOver leaves out, as they are behind a modal one.
    behind_modals: bool,
}

impl Extent {
    /// VoiceOver also leaves out the sheet of Face ID, which the home screen's process draws, so all of that one is read.
    fn of_front(process: Option<&str>, max_children: u32) -> Self {
        Self { max_children, behind_modals: process.is_some_and(draws_home) }
    }
}

fn is_remote(element: &Element) -> bool {
    element.kind == kind::REMOTE
}

fn app(element: Id) -> Outcome<App> {
    let pid = process_of(&element)?;
    Ok(App { element, pid })
}

fn process_of(element: &AnyObject) -> Outcome<i32> {
    guard("reading an element's process id", || Ok(unsafe { msg_send![element, pid] }))
}

fn whole(value: &AnyObject) -> i64 {
    value.downcast_ref::<NSNumber>().map_or(0, |number| number.as_i64())
}

fn text(value: &AnyObject) -> String {
    match value.downcast_ref::<NSString>() {
        Some(text) => text.to_string(),
        None => value.downcast_ref::<NSNumber>().map(|number| number.stringValue().to_string()).unwrap_or_default(),
    }
}

fn rect(value: &AnyObject) -> Rect {
    if value.downcast_ref::<NSValue>().is_none() || !responds(value, sel!(rectValue)) {
        return Rect::default();
    }
    let NSRect { origin, size } = unsafe { msg_send![value, rectValue] };
    // An element with no place on the screen is at infinity, which JSON has no word for.
    if [origin.x, origin.y, size.width, size.height].iter().all(|side| side.is_finite()) {
        Rect { x: origin.x, y: origin.y, width: size.width, height: size.height }
    } else {
        Rect::default()
    }
}

fn point(value: &AnyObject) -> Option<Point> {
    if value.downcast_ref::<NSValue>().is_none() || !responds(value, sel!(pointValue)) {
        return None;
    }
    let NSPoint { x, y } = unsafe { msg_send![value, pointValue] };
    Some(Point { x, y })
}

fn element(attributes: &Dict, depth: u32) -> Element {
    let get = |attribute: i64| attributes.objectForKey(&NSNumber::new_i64(attribute));
    let read = |attribute| get(attribute).map(|value| text(&value)).unwrap_or_default();
    let traits = get(attribute::TRAITS).map_or(0, |value| whole(&value) as u64);
    let class = read(attribute::BASE_TYPE);
    let frame = get(attribute::FRAME).map(|value| rect(&value)).unwrap_or_default();
    // One that has none, such as a menu's button, says that it is at zero.
    let activation = get(attribute::ACTIVATION_POINT).and_then(|value| point(&value)).filter(|point| *point != Point::default() && frame.contains(*point));
    Element {
        depth,
        kind: element_kind(get(attribute::AUTOMATION_TYPE).map_or(0, |value| whole(&value) as u16), traits, &class),
        traits,
        frame,
        activation: activation.map(|point| Point { x: point.x - frame.x, y: point.y - frame.y }),
        class,
        label: read(attribute::LABEL),
        identifier: read(attribute::IDENTIFIER),
        value: read(attribute::VALUE),
        placeholder: read(attribute::PLACEHOLDER),
        address: read(attribute::ADDRESS),
        in_transition: get(attribute::IN_TRANSITION).is_some_and(|value| whole(&value) == 1),
        overflows: false,
    }
}

/// What an optional probe answered, or `None` once its own budget ran out, which the call may outlast.
fn in_budget<T>(probed: Outcome<T>, call: &Call) -> Outcome<Option<T>> {
    match probed {
        Ok(answer) => Ok(Some(answer)),
        Err(failure) if failure.code == DriverErrorCode::Timeout => call.check().map(|()| None),
        Err(failure) => Err(failure),
    }
}

/// Tells one layout of an app from another: what its elements are, where they are, and which of them are probed.
fn layout_hash(pid: i32, list: &[Element], candidates: &[(usize, Vec<usize>)]) -> u64 {
    let mut hasher = DefaultHasher::new();
    pid.hash(&mut hasher);
    for element in list {
        let Rect { x, y, width, height } = element.frame;
        (element.kind, element.depth, [x, y, width, height].map(f64::to_bits), &element.address, element.in_transition).hash(&mut hasher);
    }
    candidates.hash(&mut hasher);
    hasher.finish()
}

fn root_screen(list: &[Element]) -> Rect {
    let mut screen = Rect::default();
    for element in list {
        if matches!(element.kind, kind::APPLICATION | kind::WINDOW) && element.frame.area() > screen.area() {
            screen = element.frame;
        }
    }
    if screen.is_empty() { list.first().map_or(Rect::default(), |first| first.frame) } else { screen }
}

/// Whether a process draws what is being dragged. SpringBoard gives it the whole screen at all times, and it has no elements.
fn draws_drags(process: &str) -> bool {
    process == "druid"
}

/// Whether a process draws a part of the Dock. iPadOS names it as the app in front of the home screen, and its tree is empty.
fn serves_the_dock(process: &str) -> bool {
    process == "DockFolderViewService"
}

/// Whether the process draws the home screen, and what the system shows over an app.
pub fn draws_home(process: &str) -> bool {
    matches!(process, "SpringBoard" | "PineBoard" | "HeadBoard")
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2::ClassType;
    use objc2::rc::{Weak, autoreleasepool};
    use objc2::runtime::AnyClass;
    use objc2_foundation::{NSDictionary, NSObject, NSSize};

    #[test]
    fn a_notification_of_the_simulator_is_not_kept_for_a_main_queue_that_never_runs() {
        load(FRAMEWORK).expect("part of macOS");
        drop_notifications();
        let data = NSObject::new();
        let kept = Weak::from_retained(&data);
        autoreleasepool(|_| unsafe {
            let translator: Id = msg_send![class(c"AXPTranslator").expect("a class"), sharedInstance];
            let _: () = msg_send![&*translator, handleNotification: 4u64, data: &*data, associatedObject: NIL];
        });
        drop(data);
        assert!(kept.load().is_none(), "a block on the main queue still holds it");
    }

    #[test]
    fn only_the_service_of_the_dock_gives_way_to_the_home_screen() {
        assert!(serves_the_dock("DockFolderViewService"));
        assert!(!["SpringBoard", "Preferences", "SafariViewService"].into_iter().any(serves_the_dock));
    }

    #[test]
    fn only_the_home_screen_is_read_with_what_is_behind_a_modal_screen() {
        assert!(Extent::of_front(Some("SpringBoard"), MAX_CHILDREN).behind_modals, "the sheet of Face ID is among it");
        assert!(![Some("Preferences"), None].into_iter().any(|process| Extent::of_front(process, MAX_CHILDREN).behind_modals));
    }

    #[test]
    fn an_activation_point_at_zero_is_none_also_in_a_frame_that_starts_there() {
        let read = |x: f64, y: f64| {
            let frame = NSValue::new(NSRect { origin: NSPoint { x: 0.0, y: 0.0 }, size: NSSize { width: 100.0, height: 40.0 } });
            let keys = [attribute::FRAME, attribute::ACTIVATION_POINT].map(NSNumber::new_i64);
            let values = [frame, NSValue::new(NSPoint { x, y })];
            let attributes = NSDictionary::from_retained_objects(&[&*keys[0], &*keys[1]], &values);
            let attributes: Retained<Dict> = unsafe { Retained::cast_unchecked(attributes) };
            element(&attributes, 0).activation
        };
        assert_eq!([read(0.0, 0.0), read(20.0, 0.0), read(200.0, 0.0)], [None, Some(Point { x: 20.0, y: 0.0 }), None]);
    }

    #[test]
    fn only_the_layer_of_a_drag_may_have_no_tree() {
        assert!(draws_drags("druid"));
        assert!(!["com.apple.WebKit.WebContent", "WidgetRenderer_Default"].into_iter().any(draws_drags));
    }

    #[test]
    fn a_method_of_another_shape_is_not_taken_for_the_one_that_gets_notifications() {
        load(FRAMEWORK).expect("part of macOS");
        let method = |class: &'static AnyClass, name| class.instance_method(name).expect("a method");
        let translator = class(c"AXPTranslator").expect("a class");
        assert!(takes_a_notification(method(translator, sel!(handleNotification:data:associatedObject:))));
        for name in [sel!(isEqual:), sel!(doesNotRecognizeSelector:), sel!(performSelector:withObject:withObject:)] {
            assert!(!takes_a_notification(method(NSObject::class(), name)), "{name}");
        }
    }
}
