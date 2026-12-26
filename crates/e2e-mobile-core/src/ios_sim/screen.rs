//! The screen: its pixels, when they last changed, and which way the interface is turned.
//!
//! The simulator draws into a surface that this process maps, so reading it takes no request, no encoder, and no file.

use super::device::Device;
use super::objc::*;
use crate::call::Call;
use crate::frames::{FrameTracker, PixelOrder, Pixels, Thumbnail};
use crate::types::*;
use block2::{ManualBlockEncoding, RcBlock};
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, MessageReceiver, Sel};
use objc2::{msg_send, sel};
use objc2_foundation::{NSNumber, NSUUID};
use std::ffi::{CStr, c_void};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::time::{Duration, Instant};

/// Between two looks at whether the screen changed: a frame at 60 Hz.
const FRAME: Duration = Duration::from_millis(16);

#[link(name = "IOSurface", kind = "framework")]
unsafe extern "C" {
    fn IOSurfaceLock(surface: *const c_void, options: u32, seed: *mut u32) -> i32;
    fn IOSurfaceUnlock(surface: *const c_void, options: u32, seed: *mut u32) -> i32;
    fn IOSurfaceGetBaseAddress(surface: *const c_void) -> *const u8;
    fn IOSurfaceGetBytesPerRow(surface: *const c_void) -> usize;
    fn IOSurfaceGetWidth(surface: *const c_void) -> usize;
    fn IOSurfaceGetHeight(surface: *const c_void) -> usize;
    fn IOSurfaceGetPixelFormat(surface: *const c_void) -> u32;
}

/// A surface that may be read until this is dropped, by a panic too.
struct Locked(*const c_void);

impl Locked {
    const READ_ONLY: u32 = 1;

    /// # Safety
    /// `surface` is an IOSurface, and outlives this.
    unsafe fn new(surface: *const c_void) -> Option<Self> {
        (unsafe { IOSurfaceLock(surface, Self::READ_ONLY, std::ptr::null_mut()) } == 0).then(|| Self(surface))
    }
}

impl Drop for Locked {
    fn drop(&mut self) {
        unsafe { IOSurfaceUnlock(self.0, Self::READ_ONLY, std::ptr::null_mut()) };
    }
}

/// CoreSimulator's proxies send a block over XPC and refuse one that does not name its types, as Rust's do not.
struct RectsBlock;
// SAFETY: the encoding is that of a block that takes one object and answers nothing.
unsafe impl ManualBlockEncoding for RectsBlock {
    type Arguments = (*mut AnyObject,);
    type Return = ();
    const ENCODING_CSTR: &'static CStr = c"v16@?0@8";
}

pub struct Screen {
    display: Shared<Id>,
    callback: Shared<Id>,
    /// When the last frame came, on the `uptime_ns` clock.
    drawn: Arc<AtomicU64>,
    frames: Arc<AtomicU64>,
}

/// The pixels of the screen held upright, four bytes each in the order blue, green, red, alpha, with no padding.
pub struct Frame {
    pub width: usize,
    pub height: usize,
    pub data: Vec<u8>,
}

fn raw(surface: &Id) -> *const c_void {
    Retained::as_ptr(surface).cast()
}

impl Screen {
    pub fn connect(device: &Device, call: &Call) -> Outcome<Self> {
        let display = loop {
            if let Some(display) = main_display(device)? {
                break display;
            }
            // A device that just booted has no surface until its first frame.
            call.wait(Duration::from_millis(50))?;
        };
        let callback: Id = NSUUID::new().into();
        let (drawn, frames) = (Arc::new(AtomicU64::new(uptime_ns())), Arc::new(AtomicU64::new(0)));
        let (at, count) = (drawn.clone(), frames.clone());
        let on_frame = RcBlock::with_encoding::<_, _, _, RectsBlock>(move |_: *mut AnyObject| {
            at.store(uptime_ns(), Relaxed);
            count.fetch_add(1, Relaxed);
        });
        guard("watching the screen", || {
            let _: () = unsafe { msg_send![&*display, registerCallbackWithUUID: &*callback, damageRectanglesCallback: &*on_frame] };
            Ok(())
        })?;
        Ok(Self { display: Shared(display), callback: Shared(callback), drawn, frames })
    }

    fn pixels<T>(&self, read: impl FnOnce(Pixels<'_>) -> Outcome<T>) -> Outcome<T> {
        guard("reading the screen", || {
            let surface: Option<Id> = unsafe { msg_send![&*self.display.0, framebufferSurface] };
            let surface = surface.ok_or_else(|| DriverFailure::engine("the simulator's screen has no picture").retryable())?;
            let surface = raw(&surface);
            unsafe {
                let format = IOSurfaceGetPixelFormat(surface);
                if format != u32::from_be_bytes(*b"BGRA") {
                    return Err(DriverFailure::engine(format!("the simulator's screen has pixels of an unknown format, {format:#x}")));
                }
                let _locked = Locked::new(surface).ok_or_else(|| DriverFailure::engine("the simulator's screen could not be locked").retryable())?;
                let (width, height, stride) = (IOSurfaceGetWidth(surface), IOSurfaceGetHeight(surface), IOSurfaceGetBytesPerRow(surface));
                let base = IOSurfaceGetBaseAddress(surface);
                if base.is_null() || stride < width * 4 {
                    Err(DriverFailure::engine("the simulator's screen could not be read").retryable())
                } else {
                    let data = std::slice::from_raw_parts(base, stride * height);
                    read(Pixels { data, width, height, stride, order: PixelOrder::Bgra })
                }
            }
        })
    }

    pub fn frame(&self) -> Outcome<Frame> {
        self.pixels(|Pixels { data, width, height, stride, .. }| {
            let mut packed = Vec::with_capacity(width * height * 4);
            for row in data.chunks_exact(stride) {
                packed.extend_from_slice(&row[..width * 4]);
            }
            Ok(Frame { width, height, data: packed })
        })
    }

    /// Copies the screen into rows of another length.
    pub fn copy_to(&self, target: &mut [u8], target_stride: usize) -> Outcome<()> {
        self.pixels(|Pixels { data, width, stride, .. }| {
            for (row, target) in data.chunks_exact(stride).zip(target.chunks_exact_mut(target_stride)) {
                let bytes = (width * 4).min(target_stride);
                target[..bytes].copy_from_slice(&row[..bytes]);
            }
            Ok(())
        })
    }

    pub fn size(&self) -> Outcome<(usize, usize)> {
        self.pixels(|pixels| Ok((pixels.width, pixels.height)))
    }

    pub fn thumbnail(&self) -> Outcome<Thumbnail> {
        self.pixels(Thumbnail::from_pixels)
    }

    /// The frames drawn since this was connected.
    pub fn frames(&self) -> u64 {
        self.frames.load(Relaxed)
    }

    /// How long nothing was drawn.
    pub fn quiet_for(&self) -> Duration {
        Duration::from_nanos(uptime_ns().saturating_sub(self.drawn.load(Relaxed)))
    }

    /// Waits until the screen holds still for `quiet_ms`. `still` is how long it is known to have done so already.
    pub fn settle(&self, params: &SettleParams, still: Duration, call: &Call) -> Outcome<SettleResult> {
        self.settle_unless(params, still, || Ok(Duration::ZERO), call)
    }

    /// The same, but starts over, with that much more time, whenever `held_up` tells how long nothing could be drawn.
    pub fn settle_unless(&self, params: &SettleParams, still: Duration, mut held_up: impl FnMut() -> Outcome<Duration>, call: &Call) -> Outcome<SettleResult> {
        let started = Instant::now();
        let (quiet, mut limit) = (Duration::from_millis(params.quiet_ms.into()), Duration::from_millis(params.timeout_ms.into()));
        let answer = |settled, frames| SettleResult { settled, waited_ms: started.elapsed().as_secs_f64() * 1000.0, frames };
        call.check()?;
        if still >= quiet {
            return Ok(answer(true, 0));
        }
        let mut tracker = FrameTracker::new(quiet);
        let mut taken = started.checked_sub(still).unwrap_or(started);
        // The simulator says when it draws, so a screen that did not change is not read again.
        let mut last: Option<(u64, Thumbnail)> = None;
        let mut frames = 0;
        loop {
            let drawn = self.frames();
            let thumbnail = match last.take() {
                Some((seen, thumbnail)) if seen == drawn => thumbnail,
                _ => self.thumbnail()?,
            };
            last = Some((drawn, thumbnail.clone()));
            let settled = tracker.observe(thumbnail, taken, taken);
            frames += 1;
            let waited = started.elapsed();
            if settled || waited >= limit {
                return Ok(answer(settled, frames));
            }
            call.wait(FRAME.min(limit - waited))?;
            let held = held_up()?;
            if !held.is_zero() {
                limit += held;
                tracker = FrameTracker::new(quiet);
            }
            taken = Instant::now();
        }
    }

    /// Which way the interface is turned. An app that does not turn with the device keeps its own way up.
    pub fn orientation(&self) -> Orientation {
        // `UIInterfaceOrientation`, whose landscapes are named the other way around from the device's.
        match property(&self.display.0, sel!(uiOrientation)) {
            Some(2) => Orientation::PortraitUpsideDown,
            Some(3) => Orientation::LandscapeRight,
            Some(4) => Orientation::LandscapeLeft,
            _ => Orientation::Portrait,
        }
    }
}

impl Drop for Screen {
    fn drop(&mut self) {
        let _ = guard("letting go of the screen", || {
            let _: () = unsafe { msg_send![&*self.display.0, unregisterDamageRectanglesCallbackWithUUID: &*self.callback.0] };
            Ok(())
        });
    }
}

/// One of the numbers CoreSimulator keeps about a screen. Each comes as a proxy's copy of the moment it is asked for.
fn property(display: &AnyObject, name: Sel) -> Option<u32> {
    guarded(|| {
        let screen: Option<Id> = unsafe { msg_send![display, screenProperties] };
        let screen = screen.filter(|screen| responds(screen, name))?;
        // SAFETY: every property asked for here is an unsigned 32-bit number.
        Some(unsafe { MessageReceiver::send_message(&*screen, name, ()) })
    })
}

/// The device's own screen, and not one plugged into it: that is of type 0. `None` until it has a picture.
fn main_display(device: &Device) -> Outcome<Option<Id>> {
    let mut largest: Option<(usize, Id)> = None;
    for display in device.io_descriptors()? {
        if !responds(&display, sel!(framebufferSurface)) || !responds(&display, sel!(registerCallbackWithUUID:damageRectanglesCallback:)) {
            continue;
        }
        let surface: Option<Id> = guard("the simulator's screen", || Ok(unsafe { msg_send![&*display, framebufferSurface] }))?;
        let Some(surface) = surface else { continue };
        if responds(&display, sel!(screenProperties)) && property(&display, sel!(screenType)).is_some_and(|kind| kind != 0) {
            continue;
        }
        let area = unsafe { IOSurfaceGetWidth(raw(&surface)) * IOSurfaceGetHeight(raw(&surface)) };
        if largest.as_ref().is_none_or(|(known, _)| area > *known) {
            largest = Some((area, display));
        }
    }
    Ok(largest.map(|(_, display)| display))
}

impl Frame {
    /// The picture as the user sees it.
    pub fn turned(self, orientation: Orientation) -> Self {
        let (width, height) = (self.width, self.height);
        let source = self.data.as_chunks::<4>().0;
        let turn = |width: usize, height: usize, from: &dyn Fn(usize, usize) -> usize| {
            let mut data = Vec::with_capacity(self.data.len());
            for y in 0..height {
                for x in 0..width {
                    data.extend_from_slice(&source[from(x, y)]);
                }
            }
            Self { width, height, data }
        };
        match orientation {
            Orientation::Portrait => self,
            Orientation::PortraitUpsideDown => turn(width, height, &|x, y| (height - 1 - y) * width + (width - 1 - x)),
            Orientation::LandscapeLeft => turn(height, width, &|x, y| x * width + (width - 1 - y)),
            Orientation::LandscapeRight => turn(height, width, &|x, y| (height - 1 - x) * width + y),
        }
    }

    pub fn png(&self) -> Outcome<Vec<u8>> {
        let failed = |error: png::EncodingError| DriverFailure::engine(format!("the screenshot could not be written as PNG: {error}"));
        let mut rgb = Vec::with_capacity(self.width * self.height * 3);
        for [blue, green, red, _] in self.data.as_chunks::<4>().0 {
            rgb.extend_from_slice(&[*red, *green, *blue]);
        }
        let mut image = Vec::with_capacity(1 << 20);
        let mut encoder = png::Encoder::new(&mut image, self.width as u32, self.height as u32);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_compression(png::Compression::Fast);
        encoder.write_header().and_then(|mut writer| writer.write_image_data(&rgb)).map_err(failed)?;
        Ok(image)
    }

    /// `quality` is from 1 to 100.
    pub fn jpeg(&self, quality: u8) -> Outcome<Vec<u8>> {
        jpeg::encode(self, quality)
    }
}

/// JPEG through ImageIO, which compresses faster than any encoder in Rust.
mod jpeg {
    use super::*;
    use objc2_foundation::NSDictionary;

    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGColorSpaceCreateDeviceRGB() -> *mut c_void;
        fn CGDataProviderCreateWithData(info: *mut c_void, data: *const u8, size: usize, release: *const c_void) -> *mut c_void;
        fn CGImageCreate(
            width: usize,
            height: usize,
            bits_per_component: usize,
            bits_per_pixel: usize,
            bytes_per_row: usize,
            space: *mut c_void,
            info: u32,
            provider: *mut c_void,
            decode: *const f64,
            interpolate: bool,
            intent: i32,
        ) -> *mut c_void;
    }

    #[link(name = "ImageIO", kind = "framework")]
    unsafe extern "C" {
        static kCGImageDestinationLossyCompressionQuality: *const objc2_foundation::NSString;
        fn CGImageDestinationCreateWithData(data: *mut AnyObject, kind: *const objc2_foundation::NSString, count: usize, options: *const c_void)
        -> *mut c_void;
        fn CGImageDestinationAddImage(destination: *mut c_void, image: *mut c_void, properties: *const AnyObject);
        fn CGImageDestinationFinalize(destination: *mut c_void) -> bool;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFRelease(object: *mut c_void);
    }

    /// A CoreFoundation object this owns.
    struct Owned(*mut c_void);

    impl Drop for Owned {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CFRelease(self.0) };
            }
        }
    }

    pub fn encode(frame: &Frame, quality: u8) -> Outcome<Vec<u8>> {
        const SKIP_ALPHA_FIRST: u32 = 6;
        const LITTLE_ENDIAN_32: u32 = 2 << 12;
        let failed = || DriverFailure::engine("the screenshot could not be written as JPEG");
        guard("writing a JPEG", || unsafe {
            let space = Owned(CGColorSpaceCreateDeviceRGB());
            let provider = Owned(CGDataProviderCreateWithData(std::ptr::null_mut(), frame.data.as_ptr(), frame.data.len(), std::ptr::null()));
            let info = SKIP_ALPHA_FIRST | LITTLE_ENDIAN_32;
            let image = Owned(CGImageCreate(frame.width, frame.height, 8, 32, frame.width * 4, space.0, info, provider.0, std::ptr::null(), false, 0));
            let data: Id = msg_send![class(c"NSMutableData")?, data];
            let destination = Owned(CGImageDestinationCreateWithData(Retained::as_ptr(&data).cast_mut(), &*ns("public.jpeg"), 1, std::ptr::null()));
            if image.0.is_null() || destination.0.is_null() {
                return Err(failed());
            }
            let share = NSNumber::new_f64(f64::from(quality.clamp(1, 100)) / 100.0);
            let share: &AnyObject = &share;
            let properties = NSDictionary::from_slices(&[&*kCGImageDestinationLossyCompressionQuality], &[share]);
            CGImageDestinationAddImage(destination.0, image.0, Retained::as_ptr(&properties).cast());
            if !CGImageDestinationFinalize(destination.0) {
                return Err(failed());
            }
            let (bytes, length): (*const u8, usize) = (msg_send![&*data, bytes], msg_send![&*data, length]);
            Ok(std::slice::from_raw_parts(bytes, length).to_vec())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2::class;
    use objc2_foundation::{NSDictionary, NSString};
    use std::panic::{AssertUnwindSafe, catch_unwind};

    #[test]
    fn a_panic_while_the_screen_is_read_leaves_it_unlocked() {
        let keys = ["IOSurfaceWidth", "IOSurfaceHeight", "IOSurfaceBytesPerElement"].map(NSString::from_str);
        let sizes = [8, 8, 4].map(NSNumber::new_i32);
        let properties = NSDictionary::from_retained_objects(&keys.each_ref().map(|key| &**key), &sizes);
        let surface: Id = unsafe {
            let made: objc2::rc::Allocated<AnyObject> = msg_send![class!(IOSurface), alloc];
            msg_send![made, initWithProperties: &*properties]
        };
        let surface = raw(&surface);
        let read = catch_unwind(AssertUnwindSafe(|| {
            let _locked = unsafe { Locked::new(surface) }.expect("nothing else holds it");
            panic!("a bug in what reads it");
        }));
        assert!(read.is_err());
        let unlock = || unsafe { IOSurfaceUnlock(surface, Locked::READ_ONLY, std::ptr::null_mut()) };
        assert_ne!(unlock(), 0, "there is no lock left to give back");
        std::mem::forget(unsafe { Locked::new(surface) });
        assert_eq!(unlock(), 0, "one that is still held can be");
    }

    /// Two wide and three high, each pixel's blue its number: 0 1 / 2 3 / 4 5.
    fn frame() -> Frame {
        Frame { width: 2, height: 3, data: (0..6).flat_map(|at| [at, 100, 200, 255]).collect() }
    }

    #[test]
    fn a_turned_picture_reads_as_the_user_holds_it() {
        let read = |orientation| {
            let turned = frame().turned(orientation);
            (turned.width, turned.height, turned.data.as_chunks::<4>().0.iter().map(|pixel| pixel[0]).collect::<Vec<_>>())
        };
        assert_eq!(read(Orientation::Portrait), (2, 3, vec![0, 1, 2, 3, 4, 5]));
        assert_eq!(read(Orientation::PortraitUpsideDown), (2, 3, vec![5, 4, 3, 2, 1, 0]));
        assert_eq!(read(Orientation::LandscapeLeft), (3, 2, vec![1, 3, 5, 0, 2, 4]));
        assert_eq!(read(Orientation::LandscapeRight), (3, 2, vec![4, 2, 0, 5, 3, 1]));
    }

    #[test]
    fn a_picture_turns_the_way_a_touch_does() {
        // The pixel under a touch is the one the touch lands on, in every orientation.
        let size = ViewportSize { width: 2.0, height: 3.0 };
        for orientation in [Orientation::PortraitUpsideDown, Orientation::LandscapeLeft, Orientation::LandscapeRight] {
            let turned = frame().turned(orientation);
            for (at, pixel) in turned.data.as_chunks::<4>().0.iter().enumerate() {
                let seen = Point { x: (at % turned.width) as f64 + 0.5, y: (at / turned.width) as f64 + 0.5 };
                let touched = super::super::hid::upright(seen, orientation, size);
                assert_eq!(usize::from(pixel[0]), touched.y as usize * 2 + touched.x as usize, "{orientation:?}");
            }
        }
    }

    #[test]
    fn both_formats_hold_the_colors_of_the_screen() {
        let red = Frame { width: 16, height: 8, data: [0, 0, 255, 255].repeat(16 * 8) };
        let image = red.png().expect("a PNG");
        let mut reader = png::Decoder::new(std::io::Cursor::new(image)).read_info().expect("a header");
        let mut pixels = vec![0; reader.output_buffer_size().expect("a size")];
        let info = reader.next_frame(&mut pixels).expect("pixels");
        assert_eq!((info.width, info.height, &pixels[..3]), (16, 8, &[255, 0, 0][..]));
        let image = red.jpeg(90).expect("a JPEG");
        let mut decoder = jpeg_decoder::Decoder::new(&*image);
        let pixels = decoder.decode().expect("pixels");
        let info = decoder.info().expect("a header");
        assert_eq!((info.width, info.height), (16, 8));
        assert!(pixels[0] > 240 && pixels[1] < 15 && pixels[2] < 15, "{:?}", &pixels[..3]);
    }
}
