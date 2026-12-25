//! Provides stand-ins for the editor functions on platforms where editors can't
//! be embedded yet.

use tauri::AppHandle;

use super::{EditorCapture, EditorSize, Editors, Rect};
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
    _covers: &[Rect],
    _viewport_height: f64,
) -> Result<bool, String> {
    Ok(true)
}

pub fn capture(_editors: &Editors, _id: u32) -> Result<Option<EditorCapture>, String> {
    Ok(None)
}

pub fn hide(_editors: &Editors, _id: u32) {}
