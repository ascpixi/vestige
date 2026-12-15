//! The editors (GUIs) of plugins, which are embedded in the main window, on top
//! of the nodes they belong to. The webview reserves an area of each node for the
//! editor, and keeps telling us where that area is on the screen.
//!
//! Each platform module provides the same set of functions: `show` embeds an editor
//! (hidden at first), `place` moves it over its node, and `hide` removes it again.
//! Only macOS is supported for now.

#[cfg(target_os = "macos")]
mod macos;

#[cfg(not(target_os = "macos"))]
mod unsupported;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use vst3::ComPtr;
use vst3::Steinberg::Vst::IEditControllerTrait;
use vst3::Steinberg::Vst::ViewType::kEditor;
use vst3::Steinberg::{kResultTrue, FIDString, IPlugView, IPlugViewTrait, ViewRect};

use super::instance::PluginInstance;

#[cfg(target_os = "macos")]
pub use macos::{hide, place, show, Editor};

#[cfg(not(target_os = "macos"))]
pub use unsupported::{hide, place, show, Editor};

/// The open editors, keyed by the ID of the plugin instance they belong to.
pub type Editors = Arc<Mutex<HashMap<u32, Editor>>>;

/// The event emitted to the webview when a plugin resizes its embedded editor.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const EDITOR_RESIZED_EVENT: &str = "vst-editor-resized";

/// The size of an editor at a zoom level of 100%, in CSS pixels. This is how
/// much space the webview has to reserve for it in the graph.
#[derive(Clone, Copy, Debug, serde::Serialize)]
pub struct EditorSize {
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Debug, serde::Serialize)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub struct EditorResized {
    pub instance: u32,
    pub width: f64,
    pub height: f64,
}

/// A rectangle in the coordinate space of the webview, measured in CSS pixels.
#[derive(Clone, Copy, Debug, serde::Deserialize)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Creates the editor view of `instance`. `platform_type` identifies the kind
/// of native view the editor will be attached to.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn create_view(
    instance: &PluginInstance,
    platform_type: FIDString,
) -> Result<ComPtr<IPlugView>, String> {
    let name = &instance.class.name;

    let view = unsafe { ComPtr::from_raw(instance.controller().createView(kEditor)) }
        .ok_or_else(|| format!("{name} does not have an editor."))?;

    if unsafe { view.isPlatformTypeSupported(platform_type) } != kResultTrue {
        return Err(format!(
            "The editor of {name} is not supported on this operating system."
        ));
    }

    Ok(view)
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn view_size(view: &ComPtr<IPlugView>) -> ViewRect {
    let mut size = ViewRect {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };

    unsafe { view.getSize(&mut size) };
    size
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn rect_size(rect: &ViewRect) -> (i32, i32) {
    (rect.right - rect.left, rect.bottom - rect.top)
}
