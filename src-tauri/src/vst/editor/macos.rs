//! Editors embedded in the main window, on top of the webview.
//!
//! Each editor lives in views of our own: a clipping view, which covers the part
//! of the editor's node that is visible in the graph, and a host view inside it,
//! which covers the whole node area reserved for the editor. The plugin attaches
//! its own view to the host view. The bounds of the host view are always the size
//! the plugin asked for, so when the graph is zoomed (and the host view's frame
//! shrinks or grows), AppKit scales the editor along with it.
//!
//! The clipping view is a scroll view that never scrolls. WebKit shrinks the page
//! of any web view that extends under the title bar of a window like ours, unless
//! the web view is inside a scroll view. Plenty of plugins draw their editors with
//! web views, and those would otherwise squeeze themselves into the visible part
//! of the node whenever it went under the title bar.

use std::ffi::c_void;
use std::sync::{Arc, Mutex};

use objc2::rc::Retained;
use objc2::{sel, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{NSScrollElasticity, NSScrollView, NSView};
use objc2_foundation::{NSObjectProtocol, NSPoint, NSRect, NSSize};
use tauri::{AppHandle, Emitter, Manager};
use vst3::Steinberg::{
    kInvalidArgument, kResultOk, tresult, IPlugFrame, IPlugFrameTrait, IPlugView, IPlugViewTrait,
    ViewRect,
};
use vst3::{Class, ComPtr, ComRef, ComWrapper};

use super::{
    create_view, rect_size, view_size, EditorResized, EditorSize, Editors, Rect,
    EDITOR_RESIZED_EVENT,
};
use crate::vst::instance::PluginInstance;

/// The label of the window that editors are embedded in.
const MAIN_WINDOW: &str = "main";

/// Returns the `WKWebView` of the main window. We embed editors in it directly,
/// so that they share its coordinate space (the window's own content view also
/// covers the title bar).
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

/// A view that may only be touched on the main thread. All editor functions
/// are called on the main thread (and so are plugins, when they resize their
/// editors), which is what makes sharing these between threads sound.
struct MainThreadView(Retained<NSView>);

unsafe impl Send for MainThreadView {}
unsafe impl Sync for MainThreadView {}

/// Like `MainThreadView`, but for our clipping views.
struct MainThreadScrollView(Retained<NSScrollView>);

unsafe impl Send for MainThreadScrollView {}
unsafe impl Sync for MainThreadScrollView {}

/// The editor of a plugin, embedded in the main window.
pub struct Editor {
    view: ComPtr<IPlugView>,
    frame: ComWrapper<PlugFrame>,
    clip: MainThreadScrollView,
    document: MainThreadView,
    host: Arc<MainThreadView>,

    /// The size the plugin wants its editor to be, in points.
    size: Arc<Mutex<(i32, i32)>>,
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

/// Lets plugins resize their editors. The webview is told about the new size,
/// so that it can resize the node the editor is embedded in.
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

        let (width, height) = rect_size(&*new_size);
        *self.size.lock().unwrap() = (width, height);

        // Until the webview places the editor again, the plugin will be stretched
        // to fit the old area, which is barely noticeable.
        self.host
            .0
            .setBoundsSize(NSSize::new(width as f64, height as f64));
        view.onSize(new_size);

        let payload = EditorResized {
            instance: self.instance,
            width: width as f64,
            height: height as f64,
        };

        if let Err(err) = self.app.emit(EDITOR_RESIZED_EVENT, payload) {
            log::warn!("Could not notify the webview about a resized editor: {err}");
        }

        kResultOk
    }
}

/// Embeds the editor of `instance` in the main window. The editor stays hidden
/// until it's positioned with `place`.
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

    let parent = webview_view(app)?;
    let parent = unsafe { parent.as_ref() }.ok_or("The main window does not have a webview.")?;

    let platform_type = vst3::Steinberg::kPlatformTypeNSView;
    let view = create_view(instance, platform_type)?;
    let (width, height) = rect_size(&view_size(&view));

    let clip = NSScrollView::initWithFrame(NSScrollView::alloc(main_thread), NSRect::ZERO);
    clip.setHidden(true);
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

    document.addSubview(&host.0);
    parent.addSubview(&clip);

    let size = Arc::new(Mutex::new((width, height)));

    let frame = ComWrapper::new(PlugFrame {
        instance: instance.id,
        app: app.clone(),
        host: host.clone(),
        size: size.clone(),
    });

    let attached = unsafe {
        view.setFrame(frame.as_com_ref::<IPlugFrame>().unwrap().as_ptr());

        let host_ptr = Retained::as_ptr(&host.0) as *mut c_void;
        view.attached(host_ptr, platform_type) == kResultOk
    };

    if !attached {
        unsafe { view.setFrame(std::ptr::null_mut()) };
        clip.removeFromSuperview();
        return Err(format!(
            "The editor of {} could not be opened.",
            instance.class.name
        ));
    }

    let editor = Editor {
        view,
        frame,
        clip: MainThreadScrollView(clip),
        document: MainThreadView(document),
        host,
        size,
    };

    let editor_size = editor.editor_size();
    editors.lock().unwrap().insert(instance.id, editor);
    Ok(editor_size)
}

/// Positions the editor of the plugin instance `id`. `frame` is the area of the
/// node reserved for the editor, and `clip` is the part of it that's visible.
/// `viewport_height` is the height of the page, in CSS pixels.
pub fn place(
    editors: &Editors,
    id: u32,
    frame: Rect,
    clip: Rect,
    viewport_height: f64,
    visible: bool,
) {
    let editors = editors.lock().unwrap();
    let Some(editor) = editors.get(&id) else {
        return;
    };

    let clip_view = &editor.clip.0;
    // The view was added to the webview, which outlives all editors.
    let Some(parent) = (unsafe { clip_view.superview() }) else {
        return;
    };

    if !visible || clip.width <= 0.0 || clip.height <= 0.0 {
        clip_view.setHidden(true);
        return;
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

    clip_view.setHidden(false);
}

/// Removes the editor of the plugin instance `id` from the main window, if it's shown.
pub fn hide(editors: &Editors, id: u32) {
    let editor = editors.lock().unwrap().remove(&id);
    let Some(editor) = editor else {
        return;
    };

    unsafe {
        editor.view.removed();
        editor.view.setFrame(std::ptr::null_mut());
    }

    editor.clip.0.removeFromSuperview();
    drop(editor.frame);
}
