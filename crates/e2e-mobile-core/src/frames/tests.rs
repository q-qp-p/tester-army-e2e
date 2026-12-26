use super::*;
use crate::types::DriverErrorCode;

const WIDTH: usize = 400;
const HEIGHT: usize = 800;

/// A screen of one grey, with rectangles of other greys painted over it.
fn screen(background: u8, painted: &[(usize, usize, usize, usize, u8)]) -> Thumbnail {
    let mut data = vec![background; WIDTH * HEIGHT * 4];
    for &(left, top, width, height, grey) in painted {
        for y in top..top + height {
            data[(y * WIDTH + left) * 4..(y * WIDTH + left + width) * 4].fill(grey);
        }
    }
    Thumbnail::from_pixels(Pixels { data: &data, width: WIDTH, height: HEIGHT, stride: WIDTH * 4, order: PixelOrder::Bgra }).expect("the frame fits")
}

#[test]
fn both_byte_orders_and_padded_rows_give_the_same_brightness() {
    let (width, height, stride) = (16, 8, 16 * 4 + 12);
    let paint = |pixel: [u8; 4]| {
        let mut data = vec![255; stride * height];
        for y in 0..height {
            for x in 0..width {
                data[y * stride + x * 4..][..4].copy_from_slice(&pixel);
            }
        }
        data
    };
    let read = |data: &[u8], order| Thumbnail::from_pixels(Pixels { data, width, height, stride, order }).unwrap();
    let orange = Thumbnail { width: 2, height: 1, cells: vec![161; 2] };
    assert_eq!(read(&paint([0, 145, 255, 255]), PixelOrder::Bgra), orange);
    assert_eq!(read(&paint([255, 145, 0, 255]), PixelOrder::Rgba), orange);
}

#[test]
fn a_frame_shorter_than_its_size_says_is_refused() {
    let pixels = |data, width, height, stride| Pixels { data, width, height, stride, order: PixelOrder::Rgba };
    let data = [0; 16 * 16 * 4];
    // The last row may stop where its pixels do, without its padding.
    assert!(Thumbnail::from_pixels(pixels(&data[..15 * 64 + 32], 8, 16, 64)).is_ok());
    for bad in [pixels(&data[..1000], 16, 16, 64), pixels(&data, 16, 16, 60), pixels(&data, 0, 0, 0), pixels(&data, usize::MAX, 16, 64)] {
        assert_eq!(Thumbnail::from_pixels(bad).expect_err("it does not fit").code, DriverErrorCode::EngineFailure);
    }
}

#[cfg(target_os = "macos")]
#[test]
fn a_jpeg_reads_at_an_eighth_of_its_size() {
    // 20x12, black on the left half and white on the right, so a partial block ends each row and column.
    let jpeg = include_bytes!("half.jpg");
    let thumbnail = Thumbnail::from_jpeg(jpeg).unwrap();
    assert_eq!((thumbnail.width, thumbnail.height, thumbnail.cells.len()), (3, 2, 6));
    assert!(thumbnail.cells[0] < 20 && thumbnail.cells[2] > 235, "{:?}", thumbnail.cells);
    assert_eq!(Thumbnail::from_jpeg(&jpeg[..jpeg.len() / 4]).expect_err("it is cut off").code, DriverErrorCode::EngineFailure);
}

#[test]
fn a_caret_and_a_spinner_are_not_motion_but_a_row_a_dim_and_a_rotation_are() {
    let still = screen(240, &[]);
    assert!(still.difference(&screen(240, &[(100, 300, 2, 24, 0)])).is_still(), "a caret");
    assert!(still.difference(&screen(240, &[(190, 390, 24, 24, 90)])).is_still(), "a spinner");
    assert!(!still.difference(&screen(240, &[(0, 300, WIDTH, 44, 200)])).is_still(), "a row");
    assert!(!still.difference(&screen(235, &[])).is_still(), "a dim over the whole screen");
    let turned = Thumbnail { width: still.height, height: still.width, cells: still.cells.clone() };
    assert!(!still.difference(&turned).is_still(), "a rotation");
}

#[test]
fn a_screen_settles_once_it_held_still_for_the_quiet_time() {
    let start = Instant::now();
    let at = |ms| start + Duration::from_millis(ms);
    let mut tracker = FrameTracker::new(Duration::from_millis(50));
    assert!(!tracker.observe(screen(240, &[]), at(0), at(0)));
    assert!(!tracker.observe(screen(240, &[(0, 0, WIDTH, 100, 0)]), at(60), at(60)), "it moved, so the quiet time starts over");
    assert!(!tracker.observe(screen(240, &[(0, 0, WIDTH, 100, 0)]), at(100), at(100)));
    assert!(tracker.observe(screen(240, &[(0, 0, WIDTH, 100, 0)]), at(110), at(110)));
    assert!(FrameTracker::new(Duration::ZERO).observe(screen(240, &[]), start, start), "no quiet time asked for");
}

#[test]
fn the_time_a_capture_takes_is_no_quiet_time() {
    let start = Instant::now();
    let at = |ms| start + Duration::from_millis(ms);
    let mut frames = FrameTracker::new(Duration::from_millis(50));
    assert!(!frames.observe(screen(240, &[]), at(0), at(100)));
    assert!(!frames.observe(screen(240, &[]), at(116), at(216)));
    assert!(frames.observe(screen(240, &[]), at(150), at(250)));
}

#[test]
fn a_fade_too_slow_to_see_between_two_frames_is_still_motion() {
    let start = Instant::now();
    let mut tracker = FrameTracker::new(Duration::from_millis(100));
    for step in 0..20u8 {
        let at = start + Duration::from_millis(u64::from(step) * 16);
        assert!(!tracker.observe(screen(240 - step, &[]), at, at), "frame {step}");
    }
}

#[cfg(target_os = "macos")]
#[test]
fn waiting_ends_with_an_answer_at_its_timeout_and_with_a_failure_at_the_calls() {
    let call = |ms| Call::new("settle", Duration::from_millis(ms), crate::call::CancelToken::default());
    let mut grey = 0u8;
    let mut moving = || {
        grey = grey.wrapping_add(60);
        Ok(screen(grey, &[]))
    };
    let result = wait_until_still(&SettleParams { quiet_ms: 1000, timeout_ms: 40 }, &call(60_000), &mut moving).unwrap();
    assert!(!result.settled && result.waited_ms >= 40.0 && result.frames > 0, "{result:?}");
    let params = SettleParams { quiet_ms: 1000, timeout_ms: 60_000 };
    let failure = wait_until_still(&params, &call(20), &mut moving).expect_err("the call ran out");
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Timeout, false));
    let settled = wait_until_still(&SettleParams { quiet_ms: 20, timeout_ms: 60_000 }, &call(60_000), || Ok(screen(9, &[]))).unwrap();
    assert!(settled.settled && settled.frames >= 2, "{settled:?}");
}
