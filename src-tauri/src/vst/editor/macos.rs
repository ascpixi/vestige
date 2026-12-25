//! Embeds plugin editors in the webview of the main window on macOS.

use std::cell::RefCell;
use std::ffi::c_void;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use objc2::rc::Retained;
use objc2::{define_class, msg_send, sel, DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{NSResponder, NSScrollElasticity, NSScrollView, NSView};
use objc2_core_foundation::{CFRetained, CGPoint, CGRect, CGSize};
use objc2_core_graphics::{
    kCGColorSpaceSRGB, CGBitmapContextCreate, CGColor, CGColorSpace, CGContext, CGImage,
    CGImageAlphaInfo, CGInterpolationQuality, CGWindowID, CGWindowImageOption, CGWindowListOption,
};
use objc2_foundation::{NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize};
use objc2_quartz_core::{CALayer, CATransaction};
use tauri::{AppHandle, Emitter, Manager};
use vst3::Steinberg::{
    kInvalidArgument, kPlatformTypeNSView, kResultOk, kResultTrue, tresult, IPlugFrame,
    IPlugFrameTrait, IPlugView, IPlugViewTrait, ViewRect,
};
use vst3::{Class, ComPtr, ComRef, ComWrapper};

use super::{
    create_view, rect_size, view_size, EditorCapture, EditorResized, EditorSize, Editors, Rect,
    EDITOR_RESIZED_EVENT,
};
use crate::vst::instance::PluginInstance;

const MAIN_WINDOW: &str = "main";

/// The width of editor captures, in pixels. Just enough to tell which colors an
/// editor uses.
const CAPTURE_WIDTH: usize = 64;

/// How long an editor has to be shown before we can capture it. Until macOS draws
/// the window again, captures show the window without the editor.
const CAPTURE_AFTER: Duration = Duration::from_millis(50);

/// The shade of grey behind editors, from 0.0 to 1.0. Close to the color of the
/// node area under the editor.
const EDITOR_BACKGROUND: f64 = 0.95;

/// The size of the editor area for plugins that don't know their size until
/// they're attached (like Kontakt), in points.
const FALLBACK_EDITOR_SIZE: (i32, i32) = (800, 600);

/// How far apart (in 8-bit sRGB units) the colors of a capture may be for it to
/// still count as a single color.
const BLANK_TOLERANCE: u8 = 6;

fn webview_view(app: &AppHandle) -> Result<*mut NSView, String> {
    let window = app
        .get_webview_window(MAIN_WINDOW)
        .ok_or("The main window of Vestige could not be found.")?;

    let (sender, receiver) = std::sync::mpsc::channel();

    window
        .with_webview(move |webview| {
            let _ = sender.send(webview.inner() as usize);
        })
        .map_err(|err| err.to_string())?;

    // We're on the main thread, where Tauri runs the closure right away.
    let webview = receiver
        .try_recv()
        .map_err(|_| "The webview of the main window could not be accessed.")?;

    Ok(webview as *mut NSView)
}

/// Represents a view that may only be touched on the main thread.
struct MainThreadView(Retained<NSView>);

// SAFETY: All editor functions are called on the main thread, and so are plugins
// when they resize their editors.
unsafe impl Send for MainThreadView {}
unsafe impl Sync for MainThreadView {}

#[derive(Default)]
struct ClipViewIvars {
    holes: RefCell<Vec<NSRect>>,
}

define_class!(
    // SAFETY:
    // - NSScrollView can be subclassed, and we only override `hitTest:`.
    // - `ClipView` does not implement `Drop`.
    #[unsafe(super(NSScrollView, NSView, NSResponder, NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "VestigeEditorClipView"]
    #[ivars = ClipViewIvars]
    struct ClipView;

    impl ClipView {
        /// Lets clicks inside of the holes through to the page below.
        #[unsafe(method_id(hitTest:))]
        fn hit_test(&self, point: NSPoint) -> Option<Retained<NSView>> {
            // `point` is in the coordinate space of the webview, and our bounds
            // always start at the origin.
            let origin = self.frame().origin;
            let local = NSPoint::new(point.x - origin.x, point.y - origin.y);

            let in_hole = self.ivars().holes.borrow().iter().any(|hole| contains(*hole, local));

            // The macro doesn't allow returning early.
            if in_hole {
                None
            } else {
                unsafe { msg_send![super(self), hitTest: point] }
            }
        }
    }
);

impl ClipView {
    fn new(main_thread: MainThreadMarker) -> Retained<Self> {
        let this = Self::alloc(main_thread).set_ivars(ClipViewIvars::default());
        unsafe { msg_send![super(this), initWithFrame: NSRect::ZERO] }
    }

    /// Cuts `holes` (in the coordinate space of the view) into the view, replacing
    /// the ones that were cut before.
    fn set_holes(&self, holes: Vec<NSRect>) {
        let Some(layer) = self.layer() else {
            return;
        };

        // Layers animate changes to their properties by default.
        CATransaction::begin();
        CATransaction::setDisableActions(true);

        if holes.is_empty() {
            unsafe { layer.setMask(None) };
        } else {
            // A mask only shows the parts of the layer it is opaque over, so we
            // build ours out of the parts of the view that aren't in any hole.
            let bounds = self.bounds();
            let mask = CALayer::new();
            mask.setFrame(layer.bounds());

            // The webview flips the geometry of its layer, and with it, the geometry
            // of all layers inside of it (like ours). Our view isn't flipped, though.
            let flipped = layer.contentsAreFlipped();
            let opaque = CGColor::new_generic_gray(0.0, 1.0);

            for mut part in subtract_all(bounds, &holes) {
                if flipped {
                    part.origin.y = bounds.size.height - part.origin.y - part.size.height;
                }

                let sublayer = CALayer::new();
                sublayer.setFrame(part);
                sublayer.setBackgroundColor(Some(&opaque));
                mask.addSublayer(&sublayer);
            }

            unsafe { layer.setMask(Some(&mask)) };
        }

        CATransaction::commit();
        *self.ivars().holes.borrow_mut() = holes;
    }
}

struct MainThreadClipView(Retained<ClipView>);

// SAFETY: See `MainThreadView`.
unsafe impl Send for MainThreadClipView {}
unsafe impl Sync for MainThreadClipView {}

fn contains(rect: NSRect, point: NSPoint) -> bool {
    point.x >= rect.origin.x
        && point.y >= rect.origin.y
        && point.x < rect.origin.x + rect.size.width
        && point.y < rect.origin.y + rect.size.height
}

/// Returns the parts of `rect` that aren't covered by `hole`, as up to four
/// rectangles that don't overlap.
fn subtract(rect: NSRect, hole: NSRect) -> Vec<NSRect> {
    let left = rect.origin.x;
    let bottom = rect.origin.y;
    let right = left + rect.size.width;
    let top = bottom + rect.size.height;

    let hole_left = hole.origin.x.max(left);
    let hole_bottom = hole.origin.y.max(bottom);
    let hole_right = (hole.origin.x + hole.size.width).min(right);
    let hole_top = (hole.origin.y + hole.size.height).min(top);

    if hole_left >= hole_right || hole_bottom >= hole_top {
        return vec![rect];
    }

    let span = |x0: f64, y0: f64, x1: f64, y1: f64| {
        NSRect::new(NSPoint::new(x0, y0), NSSize::new(x1 - x0, y1 - y0))
    };

    // The parts below and above the hole span the whole width of `rect`, and the
    // ones to its sides fill in the rest.
    [
        span(left, bottom, right, hole_bottom),
        span(left, hole_top, right, top),
        span(left, hole_bottom, hole_left, hole_top),
        span(hole_right, hole_bottom, right, hole_top),
    ]
    .into_iter()
    .filter(|part| part.size.width > 0.0 && part.size.height > 0.0)
    .collect()
}

fn subtract_all(rect: NSRect, holes: &[NSRect]) -> Vec<NSRect> {
    holes.iter().fold(vec![rect], |parts, hole| {
        parts
            .into_iter()
            .flat_map(|part| subtract(part, *hole))
            .collect()
    })
}

/// Represents the editor of a plugin, embedded in the main window.
pub struct Editor {
    view: ComPtr<IPlugView>,
    frame: ComWrapper<PlugFrame>,
    clip: MainThreadClipView,
    document: MainThreadView,
    host: Arc<MainThreadView>,

    /// The size of the editor the plugin asked for, in points.
    size: Arc<Mutex<(i32, i32)>>,

    /// The time the editor was last shown at, or `None` if it's hidden.
    shown_at: Mutex<Option<Instant>>,

    attached: bool,
}

impl Editor {
    fn editor_size(&self) -> EditorSize {
        // Points on macOS are the same as CSS pixels in the webview.
        let (width, height) = *self.size.lock().unwrap();

        EditorSize {
            width: width as f64,
            height: height as f64,
        }
    }
}

/// Represents the `IPlugFrame` that plugins resize their editors through.
struct PlugFrame {
    instance: u32,
    app: AppHandle,
    host: Arc<MainThreadView>,
    size: Arc<Mutex<(i32, i32)>>,
}

impl Class for PlugFrame {
    type Interfaces = (IPlugFrame,);
}

impl IPlugFrameTrait for PlugFrame {
    unsafe fn resizeView(&self, view: *mut IPlugView, new_size: *mut ViewRect) -> tresult {
        let Some(view) = ComRef::from_raw(view) else {
            return kInvalidArgument;
        };

        if new_size.is_null() {
            return kInvalidArgument;
        }

        self.set_size(rect_size(&*new_size));
        view.onSize(new_size);
        kResultOk
    }
}

impl PlugFrame {
    /// Changes the size of the editor to `size` (in points), and notifies the webview.
    fn set_size(&self, size: (i32, i32)) {
        *self.size.lock().unwrap() = size;
        let (width, height) = size;

        // Until the webview places the editor again, it'll be stretched to fit the
        // old area. It's barely noticeable.
        self.host
            .0
            .setBoundsSize(NSSize::new(width as f64, height as f64));

        let payload = EditorResized {
            instance: self.instance,
            width: width as f64,
            height: height as f64,
        };

        if let Err(err) = self.app.emit(EDITOR_RESIZED_EVENT, payload) {
            log::warn!("Could not notify the webview about a resized editor: {err}");
        }
    }
}

fn is_empty(size: (i32, i32)) -> bool {
    size.0 <= 0 || size.1 <= 0
}

fn initial_size(view: &ComPtr<IPlugView>) -> (i32, i32) {
    let size = rect_size(&view_size(view));
    if !is_empty(size) {
        return size;
    }

    // This plugin doesn't know how big its editor is until it's attached (like
    // Kontakt), and scales it to fit whatever area it gets. We pick one ourselves,
    // but if it's resizable, it can still tell us what it'd accept.
    let (width, height) = FALLBACK_EDITOR_SIZE;
    let mut rect = ViewRect {
        left: 0,
        top: 0,
        right: width,
        bottom: height,
    };

    unsafe {
        if view.canResize() == kResultTrue {
            view.checkSizeConstraint(&mut rect);
        }
    }

    let constrained = rect_size(&rect);

    if is_empty(constrained) {
        FALLBACK_EDITOR_SIZE
    } else {
        constrained
    }
}

/// Embeds the editor of `instance` in the main window. The editor stays hidden
/// until it's positioned with `place`, which is also when the plugin opens it.
pub fn show(
    app: &AppHandle,
    editors: &Editors,
    instance: &PluginInstance,
) -> Result<EditorSize, String> {
    if let Some(editor) = editors.lock().unwrap().get(&instance.id) {
        return Ok(editor.editor_size());
    }

    let main_thread =
        MainThreadMarker::new().ok_or("Editors can only be shown on the main thread.")?;

    // We embed editors in the webview directly, so that they share its coordinate
    // space. The window's own content view also covers the title bar.
    let parent = webview_view(app)?;
    let parent = unsafe { parent.as_ref() }.ok_or("The main window does not have a webview.")?;

    let view = create_view(instance, kPlatformTypeNSView)?;
    let (width, height) = initial_size(&view);

    // Each editor lives in a clipping view, which covers the visible part of its
    // node, and a host view inside it, which covers the whole area reserved for the
    // editor. The plugin attaches its own view to the host view.
    //
    // The clipping view is a scroll view that never scrolls. WebKit shrinks the page
    // of any web view that goes under the title bar, unless it's inside a scroll view,
    // and plenty of plugins draw their editors with web views.
    let clip = ClipView::new(main_thread);
    clip.setHidden(true);
    clip.setWantsLayer(true);
    clip.setDrawsBackground(false);
    clip.setHorizontalScrollElasticity(NSScrollElasticity::None);
    clip.setVerticalScrollElasticity(NSScrollElasticity::None);

    // Views stopped clipping their contents by default in macOS 14, which is also
    // when this setter was introduced. The clip view of a scroll view should clip
    // regardless, but we'd rather be sure.
    let content = clip.contentView();

    if content.respondsToSelector(sel!(setClipsToBounds:)) {
        content.setClipsToBounds(true);
    }

    // The document view always covers the clip view exactly, so there's nothing
    // to scroll. The host view sticks out of it wherever the node is clipped.
    let document = NSView::initWithFrame(NSView::alloc(main_thread), NSRect::ZERO);
    clip.setDocumentView(Some(&document));

    let host_frame = NSRect::new(NSPoint::ZERO, NSSize::new(width as f64, height as f64));
    let host = Arc::new(MainThreadView(NSView::initWithFrame(
        NSView::alloc(main_thread),
        host_frame,
    )));

    // Until the plugin draws its editor, we show a solid color, rather than the
    // page behind it. This also makes captures taken before then come out blank.
    host.0.setWantsLayer(true);
    if let Some(layer) = host.0.layer() {
        let background = CGColor::new_generic_gray(EDITOR_BACKGROUND, 1.0);
        layer.setBackgroundColor(Some(&background));
    }

    document.addSubview(&host.0);
    parent.addSubview(&clip);

    let size = Arc::new(Mutex::new((width, height)));

    let frame = ComWrapper::new(PlugFrame {
        instance: instance.id,
        app: app.clone(),
        host: host.clone(),
        size: size.clone(),
    });

    unsafe { view.setFrame(frame.as_com_ref::<IPlugFrame>().unwrap().as_ptr()) };

    let editor = Editor {
        view,
        frame,
        clip: MainThreadClipView(clip),
        document: MainThreadView(document),
        host,
        size,
        shown_at: Mutex::new(None),
        attached: false,
    };

    let editor_size = editor.editor_size();
    editors.lock().unwrap().insert(instance.id, editor);
    Ok(editor_size)
}

/// Positions the editor of the plugin instance `id`. `frame` is the area of the
/// node reserved for the editor, `clip` is the part of it that's visible, and
/// `covers` are the areas of things on the page drawn over the editor. All of
/// them, as well as `viewport_height` (the height of the page), are in CSS pixels.
///
/// The plugin opens its editor the first time it's placed on the screen. If it
/// can't, the editor is removed and an error is returned. Returns `false` if the
/// editor isn't ready to be opened yet, in which case it should be placed again
/// shortly.
pub fn place(
    editors: &Editors,
    id: u32,
    frame: Rect,
    clip: Rect,
    covers: &[Rect],
    viewport_height: f64,
) -> Result<bool, String> {
    let (view, host) = {
        let editors = editors.lock().unwrap();
        let Some(editor) = editors.get(&id) else {
            return Ok(true);
        };

        let visible = position(editor, frame, clip, covers, viewport_height);
        if !visible || editor.attached {
            return Ok(true);
        }

        // AppKit only connects the layers of new views to the window the next time
        // it updates it. VSTGUI plugins (like Serum) work out which way is up from
        // the layers above theirs, and only once, so if we attach them before then,
        // they end up upside down. We wait for AppKit instead.
        //
        // We can't commit the transaction early, either. That shows our views before
        // AppKit scales them.
        let webview = unsafe { editor.clip.0.superview() };
        let connected = webview.is_some_and(|webview| in_layer_tree(&editor.host.0, &webview));

        if !connected {
            return Ok(false);
        }

        (editor.view.clone(), editor.host.clone())
    };

    // Like DAWs, we only attach the view once the editor is on the screen. Some
    // plugins don't set up their editors properly otherwise.
    //
    // The plugin may call back into us while attaching (e.g. to resize), so we
    // can't hold the editors lock here.
    let attached = unsafe {
        let host_ptr = Retained::as_ptr(&host.0) as *mut c_void;
        view.attached(host_ptr, kPlatformTypeNSView) == kResultOk
    };

    let mut editors = editors.lock().unwrap();

    if attached {
        if let Some(editor) = editors.get_mut(&id) {
            editor.attached = true;

            // Some plugins only know their size once they're attached, and don't
            // resize on their own. Others still don't know, and go with ours.
            let size = rect_size(&view_size(&view));
            let reserved = *editor.size.lock().unwrap();

            if is_empty(size) {
                let mut rect = ViewRect {
                    left: 0,
                    top: 0,
                    right: reserved.0,
                    bottom: reserved.1,
                };

                unsafe { view.onSize(&mut rect) };
            } else if size != reserved {
                editor.frame.set_size(size);
            }
        }

        return Ok(true);
    }

    if let Some(editor) = editors.remove(&id) {
        remove(editor);
    }

    Err("The plugin could not open its editor.".to_owned())
}

fn in_layer_tree(view: &NSView, ancestor: &NSView) -> bool {
    let (Some(layer), Some(target)) = (view.layer(), ancestor.layer()) else {
        return false;
    };

    let mut current = Some(layer);

    while let Some(layer) = current {
        if Retained::as_ptr(&layer) == Retained::as_ptr(&target) {
            return true;
        }

        current = layer.superlayer();
    }

    false
}

/// Positions the views of `editor` (see `place`). Returns `false` if none of the
/// editor is visible, in which case it's hidden.
fn position(
    editor: &Editor,
    frame: Rect,
    clip: Rect,
    covers: &[Rect],
    viewport_height: f64,
) -> bool {
    let clip_view = &editor.clip.0;
    // The view was added to the webview, which outlives all editors.
    let Some(parent) = (unsafe { clip_view.superview() }) else {
        return false;
    };

    if clip.width <= 0.0 || clip.height <= 0.0 {
        clip_view.setHidden(true);
        *editor.shown_at.lock().unwrap() = None;
        return false;
    }

    // The webview extends under the title bar of the window, but the page doesn't,
    // so we can't measure from the top. The bottom edges of the page and the
    // webview line up, though.
    let distance_to_bottom = viewport_height - clip.y - clip.height;
    let clip_y = if parent.isFlipped() {
        parent.bounds().size.height - distance_to_bottom - clip.height
    } else {
        distance_to_bottom
    };

    let clip_size = NSSize::new(clip.width, clip.height);
    clip_view.setFrame(NSRect::new(NSPoint::new(clip.x, clip_y), clip_size));
    editor
        .document
        .0
        .setFrame(NSRect::new(NSPoint::ZERO, clip_size));
    clip_view.contentView().scrollToPoint(NSPoint::ZERO);

    // Our document view isn't flipped, so we have to do the same conversion again.
    let host_y = clip.height - (frame.y - clip.y) - frame.height;
    let host = &editor.host.0;

    host.setFrame(NSRect::new(
        NSPoint::new(frame.x - clip.x, host_y),
        NSSize::new(frame.width, frame.height),
    ));

    // Setting the frame resets the bounds, and it's the bounds that make the
    // editor scale with the graph.
    let (width, height) = *editor.size.lock().unwrap();
    host.setBoundsSize(NSSize::new(width as f64, height as f64));

    // The covers are measured from the top of the page as well.
    let holes = covers
        .iter()
        .map(|cover| {
            NSRect::new(
                NSPoint::new(
                    cover.x - clip.x,
                    clip.height - (cover.y - clip.y) - cover.height,
                ),
                NSSize::new(cover.width, cover.height),
            )
        })
        .collect();

    clip_view.set_holes(holes);

    if clip_view.isHidden() {
        clip_view.setHidden(false);
        *editor.shown_at.lock().unwrap() = Some(Instant::now());
    }

    true
}

/// Removes the editor of the plugin instance `id` from the main window, if it's shown.
pub fn hide(editors: &Editors, id: u32) {
    let editor = editors.lock().unwrap().remove(&id);
    if let Some(editor) = editor {
        remove(editor);
    }
}

fn remove(editor: Editor) {
    unsafe {
        // Plugins don't expect to be told to remove views they never attached,
        // and some (like OTT) crash if they are.
        if editor.attached {
            editor.view.removed();
        }

        editor.view.setFrame(std::ptr::null_mut());
    }

    editor.clip.0.removeFromSuperview();
    drop(editor.frame);
}

/// Captures a small image of the editor of the plugin instance `id`, as it's shown
/// on the screen. Returns `None` if the editor isn't on the screen right now.
pub fn capture(editors: &Editors, id: u32) -> Result<Option<EditorCapture>, String> {
    let editors = editors.lock().unwrap();
    let editor = editors
        .get(&id)
        .ok_or("The editor of this plugin isn't shown.")?;

    let shown_at = *editor.shown_at.lock().unwrap();
    if !shown_at.is_some_and(|x| x.elapsed() >= CAPTURE_AFTER) {
        return Ok(None);
    }

    // We capture what's on the screen, rather than asking the plugin's view to draw
    // into a bitmap. That doesn't work for views that draw with Metal or OpenGL,
    // and plugins don't expect to draw outside of their usual cycle.
    let captured = capture_from_window(&editor.host.0, &editor.clip.0).and_then(|x| shrink(&x));

    // Windows that macOS isn't drawing right now (e.g. on another desktop) come
    // out blank.
    Ok(captured.filter(|x| !is_blank(x)))
}

fn intersection(a: NSRect, b: NSRect) -> NSRect {
    let left = a.origin.x.max(b.origin.x);
    let bottom = a.origin.y.max(b.origin.y);
    let right = (a.origin.x + a.size.width).min(b.origin.x + b.size.width);
    let top = (a.origin.y + a.size.height).min(b.origin.y + b.size.height);

    NSRect::new(
        NSPoint::new(left, bottom),
        NSSize::new((right - left).max(0.0), (top - bottom).max(0.0)),
    )
}

/// Captures the part of the window that `view` covers inside of `clip`, as it's
/// currently shown.
fn capture_from_window(view: &NSView, clip: &NSView) -> Option<CFRetained<CGImage>> {
    let window = view.window()?;

    // AppKit's own `visibleRect` doesn't account for our clipping view, as it
    // doesn't lay out its views like a scroll view that actually scrolls.
    let visible = intersection(
        view.convertRect_toView(view.bounds(), None),
        clip.convertRect_toView(clip.bounds(), None),
    );

    if visible.size.width < 1.0 || visible.size.height < 1.0 {
        return None;
    }

    // Apple wants us to use ScreenCaptureKit instead, but that needs the user to
    // let Vestige record their screen, which isn't needed to capture our own window.
    #[allow(deprecated)]
    let image = objc2_core_graphics::CGWindowListCreateImage(
        CGRect::new(CGPoint::new(f64::INFINITY, f64::INFINITY), CGSize::ZERO),
        CGWindowListOption::OptionIncludingWindow,
        window.windowNumber() as CGWindowID,
        CGWindowImageOption::BoundsIgnoreFraming,
    )?;

    // The window's content covers its whole frame (title bar included), and the
    // image is measured from its top, in pixels rather than points.
    let window_size = window.frame().size;
    let scale = CGImage::width(Some(&image)) as f64 / window_size.width;

    let area = CGRect::new(
        CGPoint::new(
            visible.origin.x * scale,
            (window_size.height - visible.origin.y - visible.size.height) * scale,
        ),
        CGSize::new(visible.size.width * scale, visible.size.height * scale),
    );

    CGImage::with_image_in_rect(Some(&image), area)
}

/// Scales `image` down to `CAPTURE_WIDTH` pixels across, keeping its aspect ratio.
fn shrink(image: &CGImage) -> Option<EditorCapture> {
    let image_width = CGImage::width(Some(image));
    let image_height = CGImage::height(Some(image));
    if image_width == 0 || image_height == 0 {
        return None;
    }

    let width = CAPTURE_WIDTH.min(image_width);
    let height = (image_height * width / image_width).max(1);
    let mut pixels = vec![0u8; width * height * 4];

    let color_space = CGColorSpace::with_name(Some(unsafe { kCGColorSpaceSRGB }))?;
    let context = unsafe {
        CGBitmapContextCreate(
            pixels.as_mut_ptr().cast(),
            width,
            height,
            8,
            width * 4,
            Some(&color_space),
            CGImageAlphaInfo::PremultipliedLast.0,
        )
    }?;

    let area = CGRect::new(CGPoint::ZERO, CGSize::new(width as f64, height as f64));
    CGContext::set_interpolation_quality(Some(&context), CGInterpolationQuality::High);
    CGContext::draw_image(Some(&context), area, Some(image));
    drop(context);

    Some(EditorCapture {
        width,
        height,
        pixels,
    })
}

/// Returns `true` if `capture` is (mostly) transparent, or a single color.
fn is_blank(capture: &EditorCapture) -> bool {
    let pixels: Vec<&[u8]> = capture.pixels.chunks_exact(4).collect();
    let opaque = pixels.iter().filter(|x| x[3] > 200).count();
    if opaque < pixels.len() / 2 {
        return true;
    }

    let first = pixels[0];
    let differs = |pixel: &&[u8]| (0..3).any(|i| pixel[i].abs_diff(first[i]) > BLANK_TOLERANCE);
    !pixels.iter().any(differs)
}
