//! The items of a long list that are out of view, read after the rest of the window. A window with a table of a
//! thousand rows would otherwise spend the node budget on rows no one sees, and leave out what comes after the table:
//! its column headers, the toolbar, the search field.
//!
//! An item is out of view when its own frame lies wholly outside the part of the screen the list shows in, so no pixel
//! of it is drawn: leaving it out of a read (`elided`) hides nothing a screenshot shows. The rows that are on screen are
//! read in their place, as before.

use super::{RawNode, Walk, floats, outside};
use crate::ax::{self, Element, Value};
use crate::roles;
use crate::windows::Rect;

/// The fewest children a list must have before its items out of view are read last. A shorter list is read in order,
/// as it always was.
pub(super) const LONG_LIST: usize = 100;

/// The children of one long list left for the end of the read.
pub(super) struct Deferred {
    /// The level the children are read at.
    level: usize,
    /// The part of the screen the children show in.
    clip: Option<Rect>,
    /// Where each child the walk listed sits among the list's children, in order.
    listed: Vec<usize>,
    /// The children out of view, each with its place among the list's children, in order.
    pending: Vec<(usize, Element)>,
}

/// What a read of one deferred child changes, so that a child cut short can be taken back whole.
struct Mark {
    refs: usize,
    content: usize,
    deferred: usize,
    complete: bool,
    timed_out: bool,
    truncated: bool,
    lost: usize,
}

impl Walk {
    /// Which of a list's children are out of view, by index; empty for a list read in order: a short one, one whose
    /// part of the screen is unknown, or one whose scan the deadline or the app stalling stopped, so the walk reads it
    /// in order and stops where it always did. A child whose frame the app did not give is read in its place: nothing
    /// proves it out of view. So is an open menu or a popover, which floats above the window and is not hidden by the
    /// list's frame, as the walk never marks one out of view: its role comes in the same call as its frame.
    pub(super) fn out_of_view(&self, role: &str, children: &[Element], clip: Option<Rect>) -> Vec<bool> {
        let Some(clip) = clip else { return Vec::new() };
        if !roles::large(role) || children.len() <= LONG_LIST {
            return Vec::new();
        }
        let mut out = Vec::with_capacity(children.len());
        for child in children {
            if self.expired() {
                return Vec::new();
            }
            out.push(match child.attributes(&["AXPosition", "AXSize", "AXRole"]) {
                Ok(values) => match (&values[0], &values[1], values[2].as_ref().and_then(Value::text)) {
                    (_, _, Some(role)) if floats(roles::role(role, None)) => false,
                    (Some(Value::Point(x, y)), Some(Value::Size(width, height)), _) => outside(Rect { x: *x, y: *y, width: *width, height: *height }, clip),
                    _ => false,
                },
                Err(ax::AX_CANNOT_COMPLETE) => return Vec::new(),
                Err(_) => false,
            });
        }
        out
    }

    /// Leaves a list's children out of view for the end of the read, or out of it: `node.elided` counts them until
    /// `fill` reads them.
    pub(super) fn defer(&mut self, node: &mut RawNode, level: usize, clip: Option<Rect>, listed: Vec<usize>, pending: Vec<(usize, Element)>) {
        if pending.is_empty() {
            return;
        }
        node.elided = pending.len();
        if self.offscreen_items {
            node.deferred = Some(self.deferred.len());
            self.deferred.push(Deferred { level, clip, listed, pending });
        }
    }

    /// Reads the children left for the end, list by list, in the order the walk met them, while the node budget and
    /// the deadline allow. A child the budget, the deadline, or a stall cuts short is taken back whole and the rest
    /// stay out: they are out of view, so the read is still whole for what the window shows.
    pub(crate) fn fill(&mut self, tree: &mut RawNode) {
        let mut next = 0;
        while next < self.deferred.len() {
            let id = next;
            next += 1;
            let job = &mut self.deferred[id];
            let (level, clip, listed, pending) = (job.level, job.clip, std::mem::take(&mut job.listed), std::mem::take(&mut job.pending));
            let total = pending.len();
            let mut done = 0;
            let mut read = Vec::new();
            for (index, element) in pending {
                if self.expired() || self.nodes >= super::MAX_NODES {
                    break;
                }
                let mark = self.mark();
                let child = self.node(&element, level, false, clip, true);
                if self.cut_since(&mark) {
                    self.restore(mark);
                    break;
                }
                done += 1;
                if let Some(child) = child {
                    read.push((index, child));
                }
            }
            if let Some(list) = find(tree, id) {
                list.elided = total - done;
                merge(&mut list.children, &listed, read);
            }
        }
    }

    fn mark(&self) -> Mark {
        Mark {
            refs: self.refs.len(),
            content: self.content.len(),
            deferred: self.deferred.len(),
            complete: self.complete,
            timed_out: self.timed_out,
            truncated: self.truncated,
            lost: self.lost,
        }
    }

    /// Whether the read since `mark` was cut short: by the node budget, the deadline, or an element that did not answer.
    fn cut_since(&self, mark: &Mark) -> bool {
        self.truncated != mark.truncated || self.timed_out != mark.timed_out || self.complete != mark.complete || self.lost != mark.lost
    }

    /// Takes back everything read since `mark`: its refs, its text, the lists found in it, and what it cut.
    fn restore(&mut self, mark: Mark) {
        self.refs.truncate(mark.refs);
        self.content.truncate(mark.content);
        self.deferred.truncate(mark.deferred);
        self.complete = mark.complete;
        self.timed_out = mark.timed_out;
        self.truncated = mark.truncated;
        self.lost = mark.lost;
    }
}

/// The node that holds the deferred children numbered `id`; `None` when an interactive read left it out.
fn find(node: &mut RawNode, id: usize) -> Option<&mut RawNode> {
    if node.deferred == Some(id) {
        return Some(node);
    }
    node.children.iter_mut().find_map(|child| find(child, id))
}

/// Puts the children read late back in their places among the ones listed in order. `listed` holds the place of each
/// child in `children`; `read` holds the late ones with theirs. Both are in order.
fn merge<T>(children: &mut Vec<T>, listed: &[usize], read: Vec<(usize, T)>) {
    if read.is_empty() {
        return;
    }
    let mut early = listed.iter().copied().zip(std::mem::take(children)).peekable();
    let mut late = read.into_iter().peekable();
    loop {
        let take_early = match (early.peek(), late.peek()) {
            (Some((a, _)), Some((b, _))) => a < b,
            (Some(_), None) => true,
            (None, Some(_)) => false,
            (None, None) => break,
        };
        let next = if take_early { early.next() } else { late.next() };
        if let Some((_, node)) = next {
            children.push(node);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::merge;

    #[test]
    fn puts_children_read_late_back_in_their_places() {
        let mut children = vec!["header", "row 3", "column"];
        merge(&mut children, &[0, 3, 6], vec![(1, "row 1"), (2, "row 2"), (4, "row 4")]);
        assert_eq!(children, ["header", "row 1", "row 2", "row 3", "row 4", "column"]);

        let mut none_early: Vec<&str> = Vec::new();
        merge(&mut none_early, &[], vec![(0, "row 0"), (1, "row 1")]);
        assert_eq!(none_early, ["row 0", "row 1"]);

        let mut nothing_late = vec!["row 0"];
        merge(&mut nothing_late, &[0], Vec::new());
        assert_eq!(nothing_late, ["row 0"]);
    }
}
