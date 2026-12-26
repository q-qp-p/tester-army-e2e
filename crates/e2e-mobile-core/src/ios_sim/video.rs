//! Recordings of the screen, encoded by the Mac's own H.264 encoder from the pixels this process already maps.
//!
//! `simctl io recordVideo` does the same from a process of its own, which takes most of a second to start and cannot show
//! where the finger is.

use super::hid::Mark;
use super::objc::*;
use super::screen::Screen;
use crate::call::Call;
use crate::types::*;
use block2::RcBlock;
use objc2::rc::autoreleasepool;
use objc2::runtime::{AnyObject, Bool};
use objc2::{Encode, Encoding, msg_send};
use objc2_foundation::NSNumber;
use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

const AV_FOUNDATION: &str = "/System/Library/Frameworks/AVFoundation.framework/AVFoundation";

/// The most frames recorded: 60 a second.
const FRAME: Duration = Duration::from_micros(16_667);

/// The radius of the mark that shows a finger, in points.
const MARK: f64 = 14.0;

/// How long a mark stays after the finger lifted. A tap alone is shorter than a frame.
const LINGER: Duration = Duration::from_millis(150);

#[repr(C)]
#[derive(Clone, Copy)]
struct Time {
    value: i64,
    scale: i32,
    flags: u32,
    epoch: i64,
}

// SAFETY: this is the layout of `CMTime`.
unsafe impl Encode for Time {
    const ENCODING: Encoding = Encoding::Struct("?", &[i64::ENCODING, i32::ENCODING, u32::ENCODING, i64::ENCODING]);
}

impl Time {
    fn at(after: Duration) -> Self {
        const VALID: u32 = 1;
        Self { value: after.as_micros() as i64, scale: 1_000_000, flags: VALID, epoch: 0 }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
struct Transform([f64; 6]);

// SAFETY: this is the layout of `CGAffineTransform`.
unsafe impl Encode for Transform {
    const ENCODING: Encoding = Encoding::Struct("CGAffineTransform", &[f64::ENCODING; 6]);
}

impl Transform {
    /// Turns the upright screen the way the user sees it, as `Frame::turned` does with its pixels.
    fn turning(to: Orientation, width: f64, height: f64) -> Self {
        Self(match to {
            Orientation::Portrait => [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
            Orientation::PortraitUpsideDown => [-1.0, 0.0, 0.0, -1.0, width, height],
            Orientation::LandscapeLeft => [0.0, -1.0, 1.0, 0.0, 0.0, width],
            Orientation::LandscapeRight => [0.0, 1.0, -1.0, 0.0, height, 0.0],
        })
    }
}

#[link(name = "CoreVideo", kind = "framework")]
unsafe extern "C" {
    fn CVPixelBufferPoolCreatePixelBuffer(allocator: *const c_void, pool: *mut AnyObject, buffer: *mut *mut AnyObject) -> i32;
    fn CVPixelBufferGetHeight(buffer: *mut AnyObject) -> usize;
    fn CVPixelBufferLockBaseAddress(buffer: *mut AnyObject, flags: u64) -> i32;
    fn CVPixelBufferUnlockBaseAddress(buffer: *mut AnyObject, flags: u64) -> i32;
    fn CVPixelBufferGetBaseAddress(buffer: *mut AnyObject) -> *mut u8;
    fn CVPixelBufferGetBytesPerRow(buffer: *mut AnyObject) -> usize;
    fn CVPixelBufferRelease(buffer: *mut AnyObject);
}

pub struct Recording {
    path: PathBuf,
    /// Dropping it ends the recording too.
    stop: Option<Sender<()>>,
    ended: Receiver<Outcome<Duration>>,
}

/// What a recording needs to show a finger.
pub struct Touches {
    pub finger: Arc<Mutex<Option<Mark>>>,
    /// Pixels of a point.
    pub scale: f64,
}

impl Recording {
    /// Starts to record, and returns once the first frame is written.
    pub fn start(path: &str, screen: Arc<Screen>, touches: Option<Touches>, call: &Call) -> Outcome<Self> {
        let path = PathBuf::from(path);
        if !path.is_absolute() || !path.parent().is_some_and(Path::is_dir) {
            return Err(DriverFailure::invalid_argument(format!("{} is not an absolute path in a directory that exists", path.display())));
        }
        if path.is_dir() {
            return Err(DriverFailure::invalid_argument(format!("{} is a directory", path.display())));
        }
        load(AV_FOUNDATION)?;
        let (stop, stopped) = mpsc::channel();
        let (begun, first) = mpsc::sync_channel(1);
        let (end, ended) = mpsc::sync_channel(1);
        let target = path.clone();
        let run = move || {
            // The pool takes the screen along, which may be dropped here last.
            let outcome = autoreleasepool(move |_| record(&target, &screen, touches.as_ref(), &stopped, || begun.try_send(()).unwrap_or_default()));
            let _ = end.send(outcome);
        };
        std::thread::Builder::new()
            .name("ios-sim-video".into())
            .spawn(run)
            .map_err(|error| DriverFailure::engine(format!("could not start a thread: {error}")))?;
        let recording = Self { path, stop: Some(stop), ended };
        loop {
            match first.recv_timeout(super::device::TICK) {
                Ok(()) => return Ok(recording),
                Err(RecvTimeoutError::Timeout) => call.check()?,
                Err(RecvTimeoutError::Disconnected) => {
                    let failed = recording.ended.recv_timeout(Duration::from_secs(1)).ok().and_then(Result::err);
                    return Err(failed.unwrap_or_else(|| DriverFailure::engine("the recording ended before its first frame")));
                }
            }
        }
    }

    /// Stops the recording that runs. A failure that is `delivered` ended it too.
    pub fn end(running: &mut Option<Self>, call: &Call) -> Outcome<VideoStopResult> {
        let video = running.as_mut().ok_or_else(|| DriverFailure::invalid_argument("no recording runs"))?;
        match video.stop(call) {
            // Its file can take longer than the call, and then the next one goes on waiting for it.
            Err(failure) if matches!(failure.code, DriverErrorCode::Timeout | DriverErrorCode::Cancelled) => Err(failure),
            stopped => {
                *running = None;
                stopped.map_err(DriverFailure::delivered)
            }
        }
    }

    /// Ends the recording, and returns once its file is complete. After a call that ended first, another can wait for the same.
    fn stop(&mut self, call: &Call) -> Outcome<VideoStopResult> {
        self.stop = None;
        let length = loop {
            match self.ended.recv_timeout(super::device::TICK) {
                Ok(outcome) => break outcome?,
                Err(RecvTimeoutError::Timeout) => call.check()?,
                Err(RecvTimeoutError::Disconnected) => return Err(DriverFailure::engine("the recording was lost")),
            }
        };
        Ok(VideoStopResult { path: self.path.to_string_lossy().into_owned(), duration_ms: length.as_secs_f64() * 1000.0 })
    }
}

impl Drop for Recording {
    fn drop(&mut self) {
        self.stop = None;
        // The index of the file is written last, and without it nothing plays. Nothing is waited for once the end was taken.
        let _ = self.ended.recv_timeout(Duration::from_secs(2));
    }
}

fn record(path: &Path, screen: &Screen, touches: Option<&Touches>, stopped: &Receiver<()>, first: impl FnOnce()) -> Outcome<Duration> {
    let mut writer = Writer::open(path, screen.size()?, screen.orientation())?;
    let started = Instant::now();
    let mut first = Some(first);
    let mut last: Option<(u64, Option<Point>)> = None;
    let finger = || {
        let mark = (*touches?.finger.lock().unwrap_or_else(PoisonError::into_inner))?;
        mark.lifted.is_none_or(|lifted| lifted.elapsed() < LINGER).then_some(mark.at)
    };
    let outcome = loop {
        let taken = Instant::now();
        let now = (screen.frames(), finger());
        if last != Some(now) {
            let mark = now.1.map(|at| (at, touches.map_or(1.0, |touches| touches.scale)));
            match autoreleasepool(|_| writer.add(screen, mark, started.elapsed())) {
                Ok(true) => {
                    last = Some(now);
                    if let Some(first) = first.take() {
                        first();
                    }
                }
                // The encoder is behind: the next round tries again.
                Ok(false) => {}
                Err(failure) => break Err(failure),
            }
        }
        match stopped.recv_timeout(FRAME.saturating_sub(taken.elapsed())) {
            Err(RecvTimeoutError::Timeout) => {}
            _ => break Ok(()),
        }
    };
    let length = started.elapsed();
    // A simulator that shut down ends its recording, whose file still holds all that came before.
    let finished = writer.finish(length);
    if last.is_none() {
        return Err(outcome.and(finished).err().unwrap_or_else(|| DriverFailure::engine("the recording has no frames")));
    }
    finished.map(|()| length)
}

struct Writer {
    writer: Id,
    input: Id,
    adaptor: Id,
    last: Duration,
}

impl Writer {
    fn open(path: &Path, (width, height): (usize, usize), orientation: Orientation) -> Outcome<Self> {
        match std::fs::remove_file(path) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                return Err(DriverFailure::invalid_argument(format!("{} cannot be replaced: {error}", path.display())));
            }
            _ => {}
        }
        // H.264 has no odd sizes.
        let (width, height) = (width & !1, height & !1);
        guard("starting a recording", || unsafe {
            let mut error = NIL;
            let url = file_url(&path.to_string_lossy());
            let writer: Option<Id> = msg_send![class(c"AVAssetWriter")?, assetWriterWithURL: &*url, fileType: &*ns("public.mpeg-4"), error: &mut error];
            let writer = some_or(writer, "opening the video file", error)?;
            let (wide, high) = (NSNumber::new_usize(width), NSNumber::new_usize(height));
            let settings = dict(&[("AVVideoCodecKey", &ns("avc1")), ("AVVideoWidthKey", &wide), ("AVVideoHeightKey", &high)]);
            let input: Id = msg_send![class(c"AVAssetWriterInput")?, assetWriterInputWithMediaType: &*ns("vide"), outputSettings: &*settings];
            let _: () = msg_send![&*input, setExpectsMediaDataInRealTime: true];
            let _: () = msg_send![&*input, setTransform: Transform::turning(orientation, width as f64, height as f64)];
            let format = NSNumber::new_u32(u32::from_be_bytes(*b"BGRA"));
            let pixels = dict(&[("PixelFormatType", &format), ("Width", &wide), ("Height", &high), ("IOSurfaceProperties", &dict(&[]))]);
            let adaptor: Id = msg_send![
                class(c"AVAssetWriterInputPixelBufferAdaptor")?,
                assetWriterInputPixelBufferAdaptorWithAssetWriterInput: &*input,
                sourcePixelBufferAttributes: &*pixels
            ];
            let _: () = msg_send![&*writer, addInput: &*input];
            let writing: Bool = msg_send![&*writer, startWriting];
            if !writing.as_bool() {
                return Err(why(&writer, "starting the recording"));
            }
            let _: () = msg_send![&*writer, startSessionAtSourceTime: Time::at(Duration::ZERO)];
            Ok(Self { writer, input, adaptor, last: Duration::ZERO })
        })
    }

    /// Adds what the screen shows. Answers false when the encoder has no room for it yet.
    fn add(&mut self, screen: &Screen, mark: Option<(Point, f64)>, at: Duration) -> Outcome<bool> {
        guard("recording a frame", || unsafe {
            let ready: Bool = msg_send![&*self.input, isReadyForMoreMediaData];
            let pool: *mut AnyObject = msg_send![&*self.adaptor, pixelBufferPool];
            if pool.is_null() {
                return Err(why(&self.writer, "the encoder"));
            }
            let mut buffer = NIL;
            if !ready.as_bool() || CVPixelBufferPoolCreatePixelBuffer(std::ptr::null(), pool, &mut buffer) != 0 {
                return Ok(false);
            }
            let buffer = Buffer(buffer);
            buffer.fill(screen, mark)?;
            let added: Bool = msg_send![&*self.adaptor, appendPixelBuffer: buffer.0, withPresentationTime: Time::at(at)];
            if !added.as_bool() {
                return Err(why(&self.writer, "recording a frame"));
            }
            self.last = at;
            Ok(true)
        })
    }

    fn finish(self, length: Duration) -> Outcome<()> {
        const COMPLETED: isize = 2;
        let (finished, wait) = mpsc::sync_channel(1);
        guard("finishing the recording", || unsafe {
            let _: () = msg_send![&*self.input, markAsFinished];
            let _: () = msg_send![&*self.writer, endSessionAtSourceTime: Time::at(length.max(self.last))];
            let on_end = RcBlock::new(move || {
                let _ = finished.try_send(());
            });
            let _: () = msg_send![&*self.writer, finishWritingWithCompletionHandler: &*on_end];
            Ok(())
        })?;
        wait.recv_timeout(Duration::from_secs(20)).map_err(|_| DriverFailure::engine("the video file was not finished in time"))?;
        let status: isize = guard("finishing the recording", || Ok(unsafe { msg_send![&*self.writer, status] }))?;
        if status == COMPLETED { Ok(()) } else { Err(why(&self.writer, "finishing the recording")) }
    }
}

fn why(writer: &AnyObject, what: &str) -> DriverFailure {
    let error: *mut AnyObject = guarded(|| Some(unsafe { msg_send![writer, error] })).unwrap_or(NIL);
    failure(what, error)
}

struct Buffer(*mut AnyObject);

impl Buffer {
    fn fill(&self, screen: &Screen, mark: Option<(Point, f64)>) -> Outcome<()> {
        unsafe {
            if CVPixelBufferLockBaseAddress(self.0, 0) != 0 {
                return Err(DriverFailure::engine("a video frame could not be written"));
            }
            let (base, stride) = (CVPixelBufferGetBaseAddress(self.0), CVPixelBufferGetBytesPerRow(self.0));
            // The buffer's own height: the screen may have changed its size since the recording started.
            let pixels = std::slice::from_raw_parts_mut(base, stride * CVPixelBufferGetHeight(self.0));
            let copied = screen.copy_to(pixels, stride);
            if let (Ok(()), Some((at, scale))) = (&copied, mark) {
                draw_mark(pixels, stride, Point { x: at.x * scale, y: at.y * scale }, MARK * scale);
            }
            CVPixelBufferUnlockBaseAddress(self.0, 0);
            copied
        }
    }
}

impl Drop for Buffer {
    fn drop(&mut self) {
        unsafe { CVPixelBufferRelease(self.0) };
    }
}

/// A half transparent disc with a light rim, which shows on any background.
fn draw_mark(pixels: &mut [u8], stride: usize, at: Point, radius: f64) {
    let height = pixels.len() / stride.max(1);
    let range = |center: f64, limit: usize| ((center - radius).max(0.0) as usize)..((center + radius).ceil().max(0.0) as usize).min(limit);
    for y in range(at.y, height) {
        for x in range(at.x, stride / 4) {
            let away = (x as f64 + 0.5 - at.x).hypot(y as f64 + 0.5 - at.y);
            if away <= radius {
                let shade: u16 = if away > radius * 0.85 { 255 } else { 90 };
                for channel in &mut pixels[y * stride + x * 4..][..3] {
                    *channel = u16::midpoint(u16::from(*channel), shade) as u8;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::call::CancelToken;

    #[test]
    fn a_recording_that_ends_after_its_call_is_there_for_the_next_one() {
        let call = |ms| Call::new("stopVideo", Duration::from_millis(ms), CancelToken::default());
        let (end, ended) = mpsc::sync_channel(1);
        let mut running = Some(Recording { path: "/tmp/a.mp4".into(), stop: None, ended });
        let failure = Recording::end(&mut running, &call(0)).expect_err("its file is not finished");
        assert_eq!((failure.code, failure.delivered, running.is_some()), (DriverErrorCode::Timeout, false, true));
        end.send(Ok(Duration::from_millis(1200))).expect("the result is still wanted");
        assert_eq!(Recording::end(&mut running, &call(60_000)), Ok(VideoStopResult { path: "/tmp/a.mp4".into(), duration_ms: 1200.0 }));
        assert!(running.is_none());
    }

    #[test]
    fn a_session_that_ends_waits_for_a_file_whose_stop_ran_out_of_time() {
        let (end, ended) = mpsc::sync_channel(0);
        let recording = Recording { path: "/tmp/a.mp4".into(), stop: None, ended };
        let finishing = std::thread::spawn(move || end.send(Ok(Duration::ZERO)));
        drop(recording);
        assert_eq!(finishing.join().expect("no panic"), Ok(()), "somebody waited for it");
    }

    #[test]
    fn a_recording_that_failed_is_over_and_its_failure_says_so() {
        let call = Call::new("stopVideo", Duration::from_secs(60), CancelToken::default());
        for outcome in [Some(Err(DriverFailure::engine("the disk is full"))), None] {
            let (end, ended) = mpsc::sync_channel(1);
            outcome.into_iter().for_each(|outcome| end.send(outcome).expect("the result is wanted"));
            drop(end);
            let mut running = Some(Recording { path: "/tmp/a.mp4".into(), stop: None, ended });
            let failure = Recording::end(&mut running, &call).expect_err("there is no video");
            assert_eq!((failure.code, failure.delivered, running.is_none()), (DriverErrorCode::EngineFailure, true, true));
        }
    }

    #[test]
    fn a_transform_puts_each_corner_where_the_turned_picture_has_it() {
        let corner = |to, x: f64, y: f64| {
            let Transform([a, b, c, d, tx, ty]) = Transform::turning(to, 100.0, 200.0);
            (a * x + c * y + tx, b * x + d * y + ty)
        };
        // Where the top left and the bottom left corners of the upright screen go.
        let corners = |to| (corner(to, 0.0, 0.0), corner(to, 0.0, 200.0));
        assert_eq!(corners(Orientation::Portrait), ((0.0, 0.0), (0.0, 200.0)));
        assert_eq!(corners(Orientation::PortraitUpsideDown), ((100.0, 200.0), (100.0, 0.0)));
        assert_eq!(corners(Orientation::LandscapeLeft), ((0.0, 100.0), (200.0, 100.0)));
        assert_eq!(corners(Orientation::LandscapeRight), ((200.0, 0.0), (0.0, 0.0)));
    }

    #[test]
    fn a_mark_at_the_edge_stays_in_the_picture() {
        let stride = 40 * 4;
        let mut pixels = vec![0; stride * 40];
        draw_mark(&mut pixels, stride, Point { x: 39.0, y: 0.0 }, 10.0);
        let at = |x: usize, y: usize| pixels[y * stride + x * 4];
        assert!(at(38, 1) > 0 && at(20, 20) == 0 && at(0, 1) == 0, "it does not wrap to the next row");
    }
}
