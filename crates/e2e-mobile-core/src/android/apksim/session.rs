//! One open instance. It opens with no app in it, and each engine runs one app, so an app that starts replaces the last one.

use super::cli::Engine;
use super::instance::{Instance, Report};
use super::secrets::{Ime, Secrets};
use super::socket::Control;
use super::tree::{self, Frames, Limits, Views};
use crate::android::input::{STILL, Screen};
use crate::android::protocol::{Display, Tree};
use crate::android::tree::{Geometry, snapshot};
use crate::android::{CLEANUP, JPEG_QUALITY, confirm};
use crate::call::Call;
use crate::driver::MobileSession;
use crate::frames::{FrameTracker, PixelOrder, Pixels, Thumbnail};
use crate::types::*;
use std::collections::HashMap;
use std::time::{Duration, Instant};

/// The screen of an instance before an app runs in it.
const DISPLAY: Display = Display { width: 1080, height: 2400, density_dpi: 420, rotation: 0 };

const POLL: Duration = Duration::from_millis(8);

/// How long an app may take to follow a turn of the display, which starts its activity anew.
const TURNS: Duration = Duration::from_secs(1);
const TURNED: Duration = Duration::from_secs(5);

/// A caret draws a frame each time it comes or goes, which is every 500 ms.
const BLINK: Duration = Duration::from_millis(400);

/// A screen that still draws after this long is compared by its pictures, of which a caret or a spinner changes little.
const DRAWS_ON: Duration = Duration::from_millis(600);

pub struct ApksimSession {
    pub(super) instance: Instance,
    pub(super) control: Control,
    /// The app this session started. Another one can run without it.
    pub(super) engine: Option<Engine>,
    /// The crash report there was before it started.
    pub(super) last_report: Report,
    coordinates: AndroidCoordinates,
    pub(super) geometry: Geometry,
    /// When this session last changed something, by whatever way.
    changed_at: Instant,
    /// The frames drawn so far, and since when there are no more.
    pub(super) frames: Option<(Frames, Instant)>,
    pub(super) secrets: Secrets,
    pub(super) app_names: HashMap<String, Option<String>>,
    /// Settings of the device, which an engine forgets when it ends.
    appearance: Option<Appearance>,
    location: Option<LocationParams>,
    orientation: Option<Orientation>,
}

impl ApksimSession {
    pub fn open(instance: Instance, coordinates: AndroidCoordinates, call: &Call) -> Outcome<Self> {
        let control = instance.control();
        let mut session = Self {
            last_report: instance.last_report(),
            instance,
            control,
            engine: None,
            coordinates,
            geometry: Geometry::new(DISPLAY, coordinates),
            changed_at: Instant::now(),
            frames: None,
            secrets: Secrets::default(),
            app_names: HashMap::new(),
            appearance: None,
            location: None,
            orientation: None,
        };
        if session.control.answers(call)? {
            session.look(Limits::default(), call)?;
        }
        Ok(session)
    }

    pub fn measures(&self) -> (CoordinateUnit, f64) {
        (self.geometry.unit(), self.geometry.scale())
    }

    /// Reads the screen as it is. What comes back still has the text of every password in it.
    pub(super) fn look(&mut self, limits: Limits, call: &Call) -> Outcome<Views> {
        let started = Instant::now();
        let mut views = loop {
            self.watch(call)?;
            let views = tree::read(&self.control.read("dump-views", call)?, limits, call)?;
            // Between two activities there is no window, and in a turn the views are where they were before it.
            let is_between = views.turning || views.tree.windows.is_empty();
            if !is_between || started.elapsed() >= TURNS {
                break views;
            }
            call.wait(POLL)?;
        };
        if views.tree.windows.len() > 1 {
            tree::cover(&mut views.tree, &tree::listed(&self.control.read("windows", call)?, call)?);
        }
        self.geometry = Geometry::new(views.tree.display, self.coordinates);
        let whole = limits.depth.is_none() && limits.children.is_none();
        if !views.fields.is_empty() {
            let ime = self.ime(call)?;
            self.secrets.look(&views, ime, whole, Instant::now());
        } else if whole {
            // Every field is gone, and the next one of the same name can be another.
            self.secrets = Secrets::default();
        }
        Ok(views)
    }

    pub(super) fn ime(&self, call: &Call) -> Outcome<Ime> {
        Ime::read(&self.control.read("input ime", call)?, call)
    }

    /// The frames drawn so far, and since when there are no more.
    fn watch(&mut self, call: &Call) -> Outcome<(&Frames, Instant)> {
        let frames = Frames::read(&self.control.read("layers", call)?, call)?;
        let now = Instant::now();
        let since = match &self.frames {
            Some((seen, since)) if *seen == frames && !frames.pending => *since,
            _ => now,
        };
        let (frames, since) = self.frames.insert((frames, since));
        Ok((frames, *since))
    }

    fn picture(&self, call: &Call) -> Outcome<Vec<u8>> {
        const SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
        let image = self.control.read("screenshot", call)?;
        if image.starts_with(SIGNATURE) { Ok(image) } else { Err(DriverFailure::engine(format!("{}: the apksim engine sent no picture", call.label()))) }
    }

    /// Gives a new engine what the last one was told.
    pub(super) fn restore_settings(&mut self, call: &Call) -> Outcome<()> {
        if let Some(appearance) = self.appearance {
            self.send_appearance(appearance, call)?;
        }
        if let Some(location) = self.location {
            self.send_location(location, call)?;
        }
        match self.orientation {
            Some(orientation) if orientation != Geometry::new(DISPLAY, self.coordinates).orientation() => self.send_orientation(orientation, call),
            _ => Ok(()),
        }
    }

    fn send_appearance(&mut self, appearance: Appearance, call: &Call) -> Outcome<()> {
        self.control.act(if appearance == Appearance::Dark { "night yes" } else { "night no" }, call).map(drop)
    }

    fn send_location(&mut self, LocationParams { latitude, longitude }: LocationParams, call: &Call) -> Outcome<()> {
        self.control.act("location enable", call)?;
        self.control.act(&format!("location set {latitude} {longitude}"), call).map(drop).map_err(DriverFailure::delivered)
    }

    fn send_orientation(&mut self, orientation: Orientation, call: &Call) -> Outcome<()> {
        let rotation = Geometry::new(DISPLAY, self.coordinates).rotation_for(orientation);
        self.control.act(&format!("rotate {}", rotation * 90), call).map(drop)
    }

    fn turn(&mut self, orientation: Orientation, call: &Call) -> Outcome<()> {
        self.orientation = Some(orientation);
        if !self.control.listens() {
            return Ok(());
        }
        self.send_orientation(orientation, call)?;
        let missing = DriverFailure::engine(format!("{}: the app did not follow the display", call.label()));
        confirm(call, TURNED, POLL, missing, || Ok(!self.look(Limits::default(), call)?.turning && self.geometry.orientation() == orientation))
    }

    fn settled(&mut self, params: &SettleParams, call: &Call) -> Outcome<SettleResult> {
        let started = Instant::now();
        let (quiet, limit) = (Duration::from_millis(params.quiet_ms.into()), Duration::from_millis(params.timeout_ms.into()));
        let (seen, mut calm) = self.watch(call)?;
        let mut seen = seen.clone();
        let (mut frames, mut drawn_at, mut views) = (0, None::<Instant>, None);
        let mut pictures = FrameTracker::new(quiet);
        loop {
            let now = Instant::now();
            let done = |settled| Ok(SettleResult { settled, waited_ms: started.elapsed().as_secs_f64() * 1000.0, frames });
            if !seen.pending && now.saturating_duration_since(calm.max(self.changed_at)) >= quiet {
                return done(true);
            }
            if started.elapsed() >= limit {
                return done(false);
            }
            if started.elapsed() >= DRAWS_ON && drawn_at.is_some_and(|at| now - at < BLINK) {
                let picture = self.picture(call)?;
                let taken = Instant::now();
                if pictures.observe(thumbnail(&picture, call)?, now, taken) {
                    return done(true);
                }
            }
            call.wait(POLL.min(limit.saturating_sub(started.elapsed())))?;
            let (latest, _) = self.watch(call)?;
            if *latest == seen {
                continue;
            }
            let now = Instant::now();
            let drawn = latest.since(&seen);
            frames += drawn.unwrap_or(1) as u32;
            seen = latest.clone();
            // Only a wait longer than a blink has to tell a caret from a change.
            let shows = if quiet >= BLINK { Some(self.read_tree(call)?) } else { None };
            let blinks = drawn == Some(1) && drawn_at.is_some_and(|at| now - at >= BLINK) && shows.is_some() && shows == views;
            if !blinks {
                calm = now;
            }
            (drawn_at, views) = (Some(now), shows);
        }
    }

    fn capture(&mut self, params: &ScreenshotParams, call: &Call) -> Outcome<ScreenshotResult> {
        let image = self.picture(call)?;
        let strange = || DriverFailure::engine(format!("{}: the apksim engine sent a picture that cannot be read", call.label()));
        let size = |at: usize| image.get(at..at + 4).map(|bytes| u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])).ok_or_else(strange);
        let (width, height, scale) = (size(16)?, size(20)?, self.geometry.scale());
        let data = match params.format {
            ImageFormat::Png => image,
            ImageFormat::Jpeg => jpeg(&image, params.quality.unwrap_or(JPEG_QUALITY).clamp(1, 100), call)?,
        };
        Ok(ScreenshotResult { data, width, height, scale, format: params.format })
    }
}

/// The pixels of a PNG as RGBA, and its width and height.
fn pixels(image: &[u8], call: &Call) -> Outcome<(Vec<u8>, usize, usize)> {
    let strange = |error: png::DecodingError| DriverFailure::engine(format!("{}: the apksim engine sent a picture that cannot be read: {error}", call.label()));
    let mut decoder = png::Decoder::new(std::io::Cursor::new(image));
    decoder.set_transformations(png::Transformations::normalize_to_color8() | png::Transformations::ALPHA);
    let mut reader = decoder.read_info().map_err(strange)?;
    let mut data = vec![0; reader.output_buffer_size().unwrap_or_default()];
    let info = reader.next_frame(&mut data).map_err(strange)?;
    if info.color_type != png::ColorType::Rgba {
        return Err(DriverFailure::engine(format!("{}: the apksim engine sent a picture with no colors", call.label())));
    }
    Ok((data, info.width as usize, info.height as usize))
}

fn thumbnail(image: &[u8], call: &Call) -> Outcome<Thumbnail> {
    let (data, width, height) = pixels(image, call)?;
    Thumbnail::from_pixels(Pixels { data: &data, width, height, stride: width * 4, order: PixelOrder::Rgba })
}

fn jpeg(image: &[u8], quality: u8, call: &Call) -> Outcome<Vec<u8>> {
    let (data, width, height) = pixels(image, call)?;
    let failed = |reason: String| DriverFailure::engine(format!("{}: the screenshot could not be written as JPEG: {reason}", call.label()));
    let (Ok(width), Ok(height)) = (u16::try_from(width), u16::try_from(height)) else { return Err(failed("it is too large".into())) };
    let mut encoded = Vec::new();
    jpeg_encoder::Encoder::new(&mut encoded, quality).encode(&data, width, height, jpeg_encoder::ColorType::Rgba).map_err(|error| failed(error.to_string()))?;
    Ok(encoded)
}

impl Screen for ApksimSession {
    fn read_tree(&mut self, call: &Call) -> Outcome<Tree> {
        let mut views = self.look(Limits::default(), call)?;
        self.secrets.hide(&mut views);
        Ok(views.tree)
    }

    fn geometry(&self) -> Geometry {
        self.geometry
    }

    fn is_quiet(&self, _: &Tree) -> bool {
        self.frames.as_ref().is_some_and(|(_, since)| since.max(&self.changed_at).elapsed() >= STILL)
    }

    fn wait_still(&mut self, params: &SettleParams, call: &Call) -> Outcome<SettleResult> {
        self.settled(params, call)
    }

    fn changed_at(&mut self) -> &mut Instant {
        &mut self.changed_at
    }

    /// Says where to read on when the app is gone because it crashed.
    fn explained(&self, failure: DriverFailure) -> DriverFailure {
        let crashed = failure.code == DriverErrorCode::AppNotOpen
            && self.engine.as_ref().is_some_and(Engine::has_ended)
            && self.instance.last_report() != self.last_report;
        if !crashed {
            return failure;
        }
        let message = format!("{}; it crashed", failure.message);
        DriverFailure { message, ..failure }.with_hint(format!("the report is {}, and can have what was typed in it", self.instance.crash_report().display()))
    }
}

impl MobileSession for ApksimSession {
    /// Ends an app this session started, which nobody else would. One it found running stays.
    fn close(&mut self, call: &Call) -> Outcome<()> {
        if let Some(engine) = self.engine.take() {
            engine.stop(&self.instance, call);
        }
        Ok(())
    }

    fn open_app(&mut self, params: &AppOpenParams, call: &Call) -> Outcome<ForegroundAppInfo> {
        self.changing(|session| session.launch_app(params, call))
    }

    fn close_app(&mut self, bundle_id: &str, call: &Call) -> Outcome<()> {
        self.changing(|session| session.stop_app(bundle_id, call))
    }

    fn install_app(&mut self, params: &AppInstallParams, call: &Call) -> Outcome<InstalledAppInfo> {
        self.changing(|session| session.install(params, call))
    }

    fn uninstall_app(&mut self, bundle_id: &str, call: &Call) -> Outcome<bool> {
        self.changing(|session| session.remove_app(bundle_id, call))
    }

    fn list_apps(&mut self, call: &Call) -> Outcome<Vec<InstalledAppInfo>> {
        self.installed_apps(call)
    }

    fn clear_app_data(&mut self, bundle_id: &str, call: &Call) -> Outcome<()> {
        self.changing(|session| session.clear_data(bundle_id, call))
    }

    fn foreground_app(&mut self, call: &Call) -> Outcome<Option<ForegroundAppInfo>> {
        self.front(call)
    }

    fn snapshot(&mut self, params: &SnapshotParams, call: &Call) -> Outcome<RawSnapshot> {
        let started = Instant::now();
        let limits = Limits { depth: params.max_depth, children: params.max_children };
        let mut views = self.look(limits, call).map_err(|failure| self.explained(failure))?;
        self.secrets.hide(&mut views);
        let capture_ms = started.elapsed().as_secs_f64() * 1000.0;
        let mut answer = snapshot(&views.tree, &self.geometry, params, &self.app_names, capture_ms);
        answer.warnings.append(&mut views.warnings);
        Ok(answer)
    }

    /// Nothing is drawn for a status bar, so none has to be made the same.
    fn screenshot(&mut self, params: &ScreenshotParams, call: &Call) -> Outcome<ScreenshotResult> {
        self.capture(params, call).map_err(|failure| self.explained(failure))
    }

    fn settle(&mut self, params: &SettleParams, call: &Call) -> Outcome<SettleResult> {
        self.settled(params, call).map_err(|failure| self.explained(failure))
    }

    fn tap(&mut self, params: &TapParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.tap_at(params, call))
    }

    fn multi_tap(&mut self, params: &MultiTapParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.tap_times(params, call))
    }

    fn long_press(&mut self, params: &LongPressParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.press_at(params, call))
    }

    fn swipe(&mut self, params: &SwipeParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.swipe_between(params, call))
    }

    fn drag(&mut self, params: &DragParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.drag_between(params, call))
    }

    fn fill(&mut self, params: &FillParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.fill_field(params, call))
    }

    fn type_text(&mut self, params: &TypeParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.type_into_focus(params, call))
    }

    fn press_key(&mut self, params: &PressKeyParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.press(params.key, call))
    }

    fn dismiss_keyboard(&mut self, call: &Call) -> Outcome<()> {
        self.changing(|session| session.close_keyboard(call))
    }

    fn back(&mut self, call: &Call) -> Outcome<()> {
        self.changing(|session| session.go_back(call))
    }

    /// The engine takes the key and stays where it is: it has no launcher to go to.
    fn home(&mut self, call: &Call) -> Outcome<()> {
        Err(DriverFailure::unsupported(format!("{}: apksim has no home screen", call.label())).with_hint("close the app, or use an emulator"))
    }

    fn press_button(&mut self, button: HardwareButton, call: &Call) -> Outcome<()> {
        self.changing(|session| session.press_hardware(button, call))
    }

    fn alert(&mut self, action: AlertAction, call: &Call) -> Outcome<()> {
        self.changing(|session| session.answer_alert(action, call))
    }

    /// An app has every permission it asks for from its start.
    fn set_permission(&mut self, params: &PermissionParams, call: &Call) -> Outcome<()> {
        self.instance.require_app(&params.bundle_id, call)?;
        if params.state == PermissionState::Grant {
            return Ok(());
        }
        Err(DriverFailure::unsupported(format!("{}: apksim grants every permission, and takes none back", call.label())).with_hint("use an emulator"))
    }

    fn set_location(&mut self, params: &LocationParams, call: &Call) -> Outcome<()> {
        self.location = Some(*params);
        if !self.control.listens() {
            return Ok(());
        }
        self.changing(|session| session.send_location(*params, call))
    }

    fn clear_location(&mut self, call: &Call) -> Outcome<()> {
        self.location = None;
        if !self.control.listens() {
            return Ok(());
        }
        self.changing(|session| session.control.act("location disable", call).map(drop))
    }

    fn set_appearance(&mut self, appearance: Appearance, call: &Call) -> Outcome<()> {
        self.appearance = Some(appearance);
        if !self.control.listens() {
            return Ok(());
        }
        self.changing(|session| session.send_appearance(appearance, call))
    }

    fn set_orientation(&mut self, orientation: Orientation, call: &Call) -> Outcome<()> {
        self.changing(|session| session.turn(orientation, call))
    }
}

impl Drop for ApksimSession {
    fn drop(&mut self) {
        let _ = self.close(&Call::new("closeSession", CLEANUP, crate::call::CancelToken::default()));
    }
}
