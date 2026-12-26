//! One thread per session, which owns everything the session holds on the simulator.
//!
//! CoreSimulator can block for as long as the simulator is stuck, and none of its calls takes a deadline. On a thread of
//! its own such a call cannot hold up the engine: the caller stops waiting when its `Call` ends.

use super::device::TICK;
use crate::call::Call;
use crate::driver::panic_text;
use crate::types::{DriverErrorCode, DriverFailure, Outcome};
use objc2::rc::autoreleasepool;
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

/// How long a call that ended may still take to stop by itself, which it does at its next `check`.
const GRACE: Duration = Duration::from_secs(1);

/// Runs one change of the device, unless the call ended before it. The device counts as touched from its start, since a
/// change that failed may have been made, but not for a refusal that says nothing was.
pub fn change<T>(touched: &AtomicBool, call: &Call, work: impl FnOnce() -> Outcome<T>) -> Outcome<T> {
    use DriverErrorCode::*;
    call.check()?;
    let earlier = touched.swap(true, SeqCst);
    work().inspect_err(|failure| {
        if matches!(failure.code, InvalidArgument | InvalidConfig | UnsupportedCapability | AppNotInstalled) {
            touched.store(earlier, SeqCst);
        }
    })
}

type Job<S> = Box<dyn FnOnce(&mut S) + Send>;

pub struct Worker<S> {
    jobs: Option<Sender<Job<S>>>,
    ended: Receiver<()>,
    /// Set by whatever changes the device, so a failure after it is `delivered`.
    touched: Arc<AtomicBool>,
}

impl<S: 'static> Worker<S> {
    /// Starts the thread, and builds what it owns there. `touched` is the flag that state sets. The thread keeps `hold`
    /// until it ends, however long after its session that is: a call that is stuck can still act on the device.
    pub fn start(
        name: String,
        touched: Arc<AtomicBool>,
        hold: impl Send + 'static,
        call: &Call,
        build: impl FnOnce(&Call) -> Outcome<S> + Send + 'static,
    ) -> Outcome<Self> {
        let (jobs, queue) = mpsc::channel::<Job<S>>();
        let (built, answer) = mpsc::sync_channel(1);
        let (end, ended) = mpsc::sync_channel(1);
        let budget = call.clone();
        let run = move || {
            match autoreleasepool(|_| catch_unwind(AssertUnwindSafe(|| build(&budget)))) {
                Ok(Ok(mut state)) => {
                    // The caller gave up: what was built is dropped, here.
                    if built.send(Ok(Ok(()))).is_ok() {
                        while let Ok(job) = queue.recv() {
                            autoreleasepool(|_| job(&mut state));
                        }
                    }
                    autoreleasepool(|_| drop(state));
                }
                Ok(Err(failure)) => drop(built.send(Ok(Err(failure)))),
                Err(panic) => drop(built.send(Err(panic))),
            }
            drop(hold);
            let _ = end.send(());
        };
        std::thread::Builder::new().name(name).spawn(run).map_err(|error| DriverFailure::engine(format!("could not start a thread: {error}")))?;
        await_answer(call, &answer).map_err(|_| stopped(call))??;
        Ok(Self { jobs: Some(jobs), ended, touched })
    }

    /// Runs work that only reads the device.
    pub fn read<T: Send + 'static>(&self, call: &Call, work: impl FnOnce(&mut S, &Call) -> Outcome<T> + Send + 'static) -> Outcome<T> {
        self.run(call, false, work)
    }

    /// Runs work that changes the device, or the app. Its failure is `delivered` once something was sent.
    pub fn act<T: Send + 'static>(&self, call: &Call, work: impl FnOnce(&mut S, &Call) -> Outcome<T> + Send + 'static) -> Outcome<T> {
        self.run(call, true, work)
    }

    fn run<T: Send + 'static>(&self, call: &Call, acts: bool, work: impl FnOnce(&mut S, &Call) -> Outcome<T> + Send + 'static) -> Outcome<T> {
        call.check()?;
        let (done, answer) = mpsc::sync_channel(1);
        let started = Arc::new(AtomicBool::new(false));
        let (touched, begun, budget) = (self.touched.clone(), started.clone(), call.clone());
        let job: Job<S> = Box::new(move |state| {
            // Its caller may have given up while an earlier call was stuck.
            if budget.check().is_err() {
                return;
            }
            touched.store(false, SeqCst);
            begun.store(true, SeqCst);
            let outcome = catch_unwind(AssertUnwindSafe(|| work(state, &budget)));
            let outcome = outcome.map(|outcome| outcome.map_err(|failure| if acts && touched.load(SeqCst) { failure.delivered() } else { failure }));
            let _ = done.send(outcome);
        });
        let gone = || DriverFailure::engine("the simulator's thread has ended").with_hint("open the session again");
        self.jobs.as_ref().ok_or_else(gone)?.send(job).map_err(|_| gone())?;
        await_answer(call, &answer).unwrap_or_else(|_| {
            let failure = stopped(call);
            // What the stuck call does from here on is anyone's guess.
            Err(if acts && started.load(SeqCst) { failure.delivered() } else { failure })
        })
    }

    /// Ends the thread and waits until it let go of the device, or for `limit`.
    pub fn stop(&mut self, limit: Duration) {
        if self.jobs.take().is_some() {
            let _ = self.ended.recv_timeout(limit);
        }
    }
}

impl<S> Drop for Worker<S> {
    fn drop(&mut self) {
        if self.jobs.take().is_some() {
            let _ = self.ended.recv_timeout(Duration::from_secs(2));
        }
    }
}

/// Runs a call that belongs to no session on a thread of its own, for the same reason.
pub fn apart<T: Send + 'static>(call: &Call, work: impl FnOnce(&Call) -> Outcome<T> + Send + 'static) -> Outcome<T> {
    let (done, answer) = mpsc::sync_channel(1);
    let budget = call.clone();
    let run = move || {
        let _ = done.send(catch_unwind(AssertUnwindSafe(|| autoreleasepool(|_| work(&budget)))));
    };
    std::thread::Builder::new().name("ios-sim".into()).spawn(run).map_err(|error| DriverFailure::engine(format!("could not start a thread: {error}")))?;
    await_answer(call, &answer).map_err(|_| stopped(call))?
}

struct Lost;

/// The answer, or `Lost` when the call ended and the work did not follow. A panic goes on in the caller, which is where the
/// session manager catches it.
fn await_answer<T>(call: &Call, answer: &Receiver<std::thread::Result<T>>) -> Result<T, Lost> {
    let mut ended: Option<Instant> = None;
    loop {
        match answer.recv_timeout(TICK) {
            Ok(Ok(value)) => return Ok(value),
            Ok(Err(panic)) => {
                eprintln!("the iOS simulator driver panicked in {}: {}", call.label(), panic_text(&*panic));
                resume_unwind(panic)
            }
            Err(RecvTimeoutError::Disconnected) => return Err(Lost),
            Err(RecvTimeoutError::Timeout) => {
                if ended.is_some_and(|ended| ended.elapsed() > GRACE) {
                    return Err(Lost);
                }
                if ended.is_none() && call.check().is_err() {
                    ended = Some(Instant::now());
                }
            }
        }
    }
}

/// Why a call has no answer: it was cancelled, or the simulator did not let go in time.
fn stopped(call: &Call) -> DriverFailure {
    match call.check() {
        Err(failure) if failure.code == DriverErrorCode::Cancelled => failure,
        Err(failure) => DriverFailure { message: format!("{}: the simulator did not respond", failure.message), ..failure }
            .with_hint("if this repeats, restart it with `xcrun simctl shutdown` and `xcrun simctl boot`"),
        Ok(()) => DriverFailure::engine(format!("{}: the simulator's thread has ended", call.label())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::call::CancelToken;

    fn worker(touched: &Arc<AtomicBool>) -> Worker<Arc<AtomicBool>> {
        let state = touched.clone();
        Worker::start("test".into(), touched.clone(), (), &call(5000), move |_| Ok(state)).unwrap_or_else(|failure| panic!("{failure}"))
    }

    fn call(ms: u64) -> Call {
        Call::new("tap", Duration::from_millis(ms), CancelToken::default())
    }

    #[test]
    fn a_failure_is_delivered_only_after_the_device_was_touched() {
        let worker = worker(&Arc::default());
        let refused = |touch: bool| {
            let work = move |touched: &mut Arc<AtomicBool>, _: &Call| -> Outcome<()> {
                touched.store(touch, SeqCst);
                Err(DriverFailure::engine("refused"))
            };
            worker.act(&call(5000), work).expect_err("refused").delivered
        };
        assert!(refused(true));
        // The first call's touch does not stick to the next one.
        assert!(!refused(false));
    }

    #[test]
    fn a_stuck_call_ends_with_its_budget_and_the_next_one_never_starts() {
        let worker = worker(&Arc::default());
        let (release, stuck) = mpsc::channel::<()>();
        let failure = worker.act(&call(30), move |_, _| stuck.recv().map_err(|_| DriverFailure::engine("lost"))).expect_err("out of time");
        assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Timeout, true));
        let late = worker.act(&call(30), |_, _| Ok(())).expect_err("the thread is busy");
        assert_eq!((late.code, late.delivered), (DriverErrorCode::Timeout, false));
        release.send(()).expect("the first call still waits");
        worker.read(&call(5000), |_, _| Ok(())).expect("the thread is free again");
    }

    #[test]
    fn a_change_counts_from_its_start_and_is_not_made_for_a_call_that_ended() {
        let worker = worker(&Arc::default());
        let failing = |codes: &'static [Option<DriverErrorCode>]| {
            let work = move |touched: &mut Arc<AtomicBool>, call: &Call| {
                codes.iter().try_for_each(|code| change(touched, call, || code.map_or(Ok(()), |code| Err(DriverFailure::new(code, "refused")))))
            };
            worker.act(&call(5000), work).expect_err("the last one fails").delivered
        };
        assert!(failing(&[Some(DriverErrorCode::EngineFailure)]), "it may have been made");
        assert!(!failing(&[Some(DriverErrorCode::AppNotInstalled)]));
        assert!(failing(&[None, Some(DriverErrorCode::UnsupportedCapability)]), "the first of two was made");

        // A permission can be several of the simulator's, and a cancel comes between two.
        let token = CancelToken::default();
        let (cancelled, cancel) = (Call::new("setPermission", Duration::from_secs(5), token.clone()), token);
        let (set, was_set) = mpsc::channel();
        let work = move |touched: &mut Arc<AtomicBool>, call: &Call| {
            [1, 2].into_iter().try_for_each(|service| {
                change(touched, call, || {
                    set.send(service).expect("the test listens");
                    cancel.cancel();
                    Ok(())
                })
            })
        };
        let failure = worker.act(&cancelled, work).expect_err("it was cancelled");
        assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Cancelled, true));
        assert_eq!(was_set.iter().collect::<Vec<_>>(), [1]);
    }

    #[test]
    fn a_stuck_call_keeps_the_device_after_its_session_and_changes_nothing_once_it_goes_on() {
        let device = Arc::new(());
        let mut worker = Worker::start("test".into(), Arc::default(), device.clone(), &call(5000), |_| Ok(())).unwrap_or_else(|failure| panic!("{failure}"));
        let (found, lookup) = mpsc::channel::<()>();
        let (removed, was_removed) = mpsc::channel::<()>();
        let token = CancelToken::default();
        let uninstall = Call::new("uninstallApp", Duration::from_secs(5), token.clone());
        token.cancel();
        let started = Call::new("uninstallApp", Duration::from_millis(20), CancelToken::default());
        let work = move |(): &mut (), _: &Call| {
            let _ = lookup.recv();
            change(&AtomicBool::new(false), &uninstall, || removed.send(()).map_err(|_| DriverFailure::engine("nobody listens")))
        };
        assert_eq!(worker.act(&started, work).expect_err("the lookup is stuck").code, DriverErrorCode::Timeout);
        worker.stop(Duration::ZERO);
        assert_eq!(Arc::strong_count(&device), 2, "no other session may have the device yet");
        found.send(()).expect("the lookup still waits");
        worker.ended.recv_timeout(Duration::from_secs(5)).expect("the thread ends");
        assert_eq!(Arc::strong_count(&device), 1);
        assert!(was_removed.recv().is_err(), "the app is still there");
    }

    #[test]
    fn a_panic_reaches_the_caller() {
        let worker = worker(&Arc::default());
        let caught = catch_unwind(AssertUnwindSafe(|| worker.read(&call(5000), |_, _| -> Outcome<()> { panic!("a bug") })));
        assert_eq!(panic_text(&*caught.expect_err("it panicked")), "a bug");
    }
}
