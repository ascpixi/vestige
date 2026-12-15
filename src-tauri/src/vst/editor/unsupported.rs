//! A stand-in for platforms where editors can't be embedded yet.

use tauri::AppHandle;

use super::{EditorSize, Editors, Rect};
use crate::vst::instance::PluginInstance;

pub struct Editor;

pub fn show(
    _app: &AppHandle,
    _editors: &Editors,
    _instance: &PluginInstance,
) -> Result<EditorSize, String> {
    Err("Plugin editors are only supported on macOS for now.".to_owned())
}

pub fn place(
    _editors: &Editors,
    _id: u32,
    _frame: Rect,
    _clip: Rect,
    _viewport_height: f64,
    _visible: bool,
) {
}

pub fn hide(_editors: &Editors, _id: u32) {}
