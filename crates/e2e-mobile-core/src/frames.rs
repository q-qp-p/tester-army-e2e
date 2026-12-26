//! Telling from its frames when the screen has stopped moving, for the backends whose device cannot tell by itself.
//!
//! Frames are compared as small brightness maps, an eighth of the screen on each side, which one core reads in well under
//! a millisecond. A blinking caret or a spinner never stops, so a change that small does not count as motion.

use crate::types::{DriverFailure, Outcome};
use std::time::{Duration, Instant};
#[cfg(target_os = "macos")]
use {
    crate::call::Call,
    crate::types::{SettleParams, SettleResult},
    jpeg_decoder::{Decoder, PixelFormat as JpegFormat},
};

/// How many screen pixels each side of a thumbnail's cell covers.
const CELL: usize = 8;

/// How much brighter or darker a cell must get to count as changed, out of 255. JPEG noise stays under it.
const CELL_CHANGE: u8 = 12;

/// The share of cells that may change on a screen that holds still: a caret is about 0.03% of a phone's screen, and a
/// spinner 0.4%.
const STILL_SHARE: f64 = 0.005;

/// The mean change of a cell on a screen that holds still, out of 255. A spinner alone stays under it; a dim over the whole
/// screen passes it while each cell still changes little.
const STILL_MEAN: f64 = 2.0;

/// How long the loop waits between two frames: one at 60 Hz.
#[cfg(target_os = "macos")]
const FRAME: Duration = Duration::from_millis(16);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PixelOrder {
    #[cfg_attr(not(target_os = "macos"), allow(dead_code, reason = "only `ios_sim` has it"))]
    Bgra,
    Rgba,
}

/// The pixels of a screen, four bytes each. `stride` is the bytes from one row to the next, which a display often pads.
#[derive(Clone, Copy, Debug)]
pub struct Pixels<'a> {
    pub data: &'a [u8],
    pub width: usize,
    pub height: usize,
    pub stride: usize,
    pub order: PixelOrder,
}

/// A screen's brightness, one byte per cell.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Thumbnail {
    width: usize,
    height: usize,
    cells: Vec<u8>,
}

/// How two thumbnails of one size differ.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Difference {
    /// The share of cells that changed, from 0 to 1.
    pub changed: f64,
    /// The mean change of a cell, from 0 to 255.
    pub mean: f64,
}

impl Difference {
    /// Whether it is no more than a caret or a spinner.
    pub fn is_still(&self) -> bool {
        self.changed <= STILL_SHARE && self.mean <= STILL_MEAN
    }
}

fn brightness(red: u8, green: u8, blue: u8) -> u32 {
    (u32::from(red) * 77 + u32::from(green) * 150 + u32::from(blue) * 29) >> 8
}

impl Thumbnail {
    /// Averages four pixels of each cell, which sees a moving edge as well as all 64 do. A partial cell at the right or
    /// bottom edge is left out.
    pub fn from_pixels(pixels: Pixels<'_>) -> Outcome<Self> {
        let Pixels { data, width, height, stride, order } = pixels;
        let row_bytes = width.checked_mul(4).filter(|bytes| *bytes <= stride);
        let needed = row_bytes.and_then(|bytes| stride.checked_mul(height.checked_sub(1)?)?.checked_add(bytes));
        if width < CELL || height < CELL || needed.is_none_or(|needed| needed > data.len()) {
            return Err(DriverFailure::engine(format!("a frame of {width}x{height} pixels does not fit its {} bytes", data.len())));
        }
        let (columns, rows) = (width / CELL, height / CELL);
        let sample = |x: usize, y: usize| {
            let at = y * stride + x * 4;
            match order {
                PixelOrder::Bgra => brightness(data[at + 2], data[at + 1], data[at]),
                PixelOrder::Rgba => brightness(data[at], data[at + 1], data[at + 2]),
            }
        };
        let (near, far) = (CELL / 4, CELL * 3 / 4);
        let mut cells = Vec::with_capacity(columns * rows);
        for y in (0..rows).map(|row| row * CELL) {
            for x in (0..columns).map(|column| column * CELL) {
                let sum = sample(x + near, y + near) + sample(x + far, y + near) + sample(x + near, y + far) + sample(x + far, y + far);
                cells.push((sum / 4) as u8);
            }
        }
        Ok(Self { width: columns, height: rows, cells })
    }

    /// Reads a JPEG at an eighth of its size, which skips most of the decoding: a block's average is stored on its own.
    #[cfg(target_os = "macos")]
    pub fn from_jpeg(data: &[u8]) -> Outcome<Self> {
        let unreadable = |error: jpeg_decoder::Error| DriverFailure::engine(format!("a JPEG frame could not be read: {error}"));
        let mut decoder = Decoder::new(data);
        decoder.read_info().map_err(unreadable)?;
        let full = decoder.info().ok_or_else(|| DriverFailure::engine("a JPEG frame has no header"))?;
        let eighth = |size: u16| size.div_ceil(CELL as u16);
        let (width, height) = decoder.scale(eighth(full.width), eighth(full.height)).map_err(unreadable)?;
        let bytes = decoder.decode().map_err(unreadable)?;
        let cells = match full.pixel_format {
            JpegFormat::L8 => bytes,
            JpegFormat::RGB24 => bytes.as_chunks().0.iter().map(|&[red, green, blue]| brightness(red, green, blue) as u8).collect(),
            other => {
                return Err(DriverFailure::engine(format!("a JPEG frame has {other:?} pixels, not a screen's")));
            }
        };
        Ok(Self { width: width.into(), height: height.into(), cells })
    }

    /// Thumbnails of different sizes, as after a rotation, differ everywhere.
    pub fn difference(&self, other: &Self) -> Difference {
        if (self.width, self.height) != (other.width, other.height) {
            return Difference { changed: 1.0, mean: 255.0 };
        }
        let (mut changed, mut total) = (0u32, 0u64);
        for (before, after) in self.cells.iter().zip(&other.cells) {
            let change = before.abs_diff(*after);
            changed += u32::from(change > CELL_CHANGE);
            total += u64::from(change);
        }
        let cells = self.cells.len().max(1) as f64;
        Difference { changed: f64::from(changed) / cells, mean: total as f64 / cells }
    }
}

/// Decides, frame by frame, whether the screen has held still for long enough.
///
/// Each frame is compared with the first one of the current still stretch, not with the last one, so a slow fade that
/// changes little per frame still counts as motion.
#[derive(Debug)]
pub struct FrameTracker {
    quiet: Duration,
    still: Option<(Thumbnail, Instant)>,
}

impl FrameTracker {
    pub fn new(quiet: Duration) -> Self {
        Self { quiet, still: None }
    }

    /// Takes the next frame, and says whether the screen has settled. One that took from `began` to `ended` to capture can show
    /// the screen of any moment in between, so only the time between two captures counts as quiet.
    pub fn observe(&mut self, frame: Thumbnail, began: Instant, ended: Instant) -> bool {
        match &self.still {
            Some((first, since)) if first.difference(&frame).is_still() => began.saturating_duration_since(*since) >= self.quiet,
            _ => {
                self.still = Some((frame, ended));
                self.quiet.is_zero()
            }
        }
    }
}

/// Captures frames until the screen holds still, or until `params.timeout_ms`, which is an answer: some screens never
/// stop. The call's own deadline and a cancel are failures.
#[cfg(target_os = "macos")]
pub fn wait_until_still(params: &SettleParams, call: &Call, mut capture: impl FnMut() -> Outcome<Thumbnail>) -> Outcome<SettleResult> {
    let started = Instant::now();
    let limit = Duration::from_millis(params.timeout_ms.into());
    let mut tracker = FrameTracker::new(Duration::from_millis(params.quiet_ms.into()));
    let mut frames = 0;
    loop {
        call.check()?;
        let taken = Instant::now();
        let frame = capture()?;
        let settled = tracker.observe(frame, taken, Instant::now());
        frames += 1;
        let waited = started.elapsed();
        if settled || waited >= limit {
            return Ok(SettleResult { settled, waited_ms: waited.as_secs_f64() * 1000.0, frames });
        }
        call.wait(FRAME.saturating_sub(taken.elapsed()).min(limit - waited))?;
    }
}

#[cfg(test)]
mod tests;
