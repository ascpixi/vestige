//! Hosts VST3 plugins. The webview controls them through the commands defined here,
//! and streams audio to them through the bridge in `bridge.rs`.

// VST3 enums are signed on Windows and unsigned everywhere else, so some casts
// that are needed on one platform are redundant on the other.
#![allow(clippy::unnecessary_cast)]

mod bridge;
mod editor;
mod host;
mod instance;
mod module;
mod scan;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Manager, State};

use bridge::Bridge;
use editor::{EditorCapture, EditorSize, Editors, Rect};
use instance::{InstanceInfo, Parameter, PluginInstance};
use module::Module;
use scan::PluginEntry;

/// The header that carries the instance ID for commands with a binary body.
const INSTANCE_HEADER: &str = "vst-instance";

const IDLE_PROCESSING_INTERVAL: Duration = Duration::from_millis(30);

/// Represents all loaded plugin instances, keyed by their IDs.
pub type Instances = Arc<Mutex<HashMap<u32, Arc<PluginInstance>>>>;

pub struct VstHost {
    instances: Instances,
    editors: Editors,
    bridge: Bridge,
    next_id: AtomicU32,

    // We never unload modules, as some plugins don't expect to be loaded again
    // after being unloaded once.
    modules: Mutex<HashMap<PathBuf, Arc<Module>>>,
}

impl VstHost {
    fn instance(&self, id: u32) -> Result<Arc<PluginInstance>, String> {
        self.instances
            .lock()
            .unwrap()
            .get(&id)
            .cloned()
            .ok_or_else(|| format!("There is no plugin instance with ID {id}."))
    }

    fn module(&self, path: &PathBuf) -> Result<Arc<Module>, String> {
        let mut modules = self.modules.lock().unwrap();

        if let Some(module) = modules.get(path) {
            return Ok(module.clone());
        }

        let module = Arc::new(Module::load(path)?);
        modules.insert(path.clone(), module.clone());
        Ok(module)
    }
}

/// Sets up plugin hosting, making `VstHost` available as managed state.
pub fn init(app: &AppHandle) -> Result<(), String> {
    let instances = Instances::default();
    let bridge = bridge::start(app.clone(), instances.clone())?;
    start_idle_processing(instances.clone());

    app.manage(VstHost {
        instances,
        editors: Editors::default(),
        bridge,
        next_id: AtomicU32::new(1),
        modules: Mutex::default(),
    });

    Ok(())
}

fn start_idle_processing(instances: Instances) {
    // We keep processing silence while no audio is streamed, like DAWs do while
    // their transport is stopped. Some plugins only apply parameter changes or
    // update their editors while processing.
    std::thread::spawn(move || loop {
        std::thread::sleep(IDLE_PROCESSING_INTERVAL);

        let current: Vec<_> = instances.lock().unwrap().values().cloned().collect();
        for instance in current {
            instance.process_idle_block();
        }
    });
}

/// Runs `task` on the main thread, and waits for its result.
pub fn run_on_main_thread<T: Send + 'static>(
    app: &AppHandle,
    task: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    let (sender, receiver) = mpsc::channel();

    app.run_on_main_thread(move || {
        let _ = sender.send(task());
    })
    .map_err(|err| format!("Could not run a task on the main thread: {err}"))?;

    receiver
        .recv()
        .map_err(|_| "The main thread dropped a task without running it.".to_owned())
}

// Commands that touch plugins are synchronous, so Tauri runs them on the main thread.
// Plugins expect everything except audio processing to happen there.

/// Returns what the webview needs to connect to the audio bridge.
#[tauri::command]
pub fn vst_bridge(host: State<'_, VstHost>) -> Bridge {
    host.bridge.clone()
}

/// Returns all installed plugins. The first call after plugins are installed
/// or updated can take a while, as new plugins have to be scanned.
#[tauri::command(async)]
pub fn vst_find_plugins(app: AppHandle) -> Vec<PluginEntry> {
    scan::find_plugins(&app)
}

/// Runs the plugin scanner if Vestige was started as a scanning process (see `scan.rs`),
/// and returns the exit code the process should exit with. Otherwise, returns `None`.
pub fn run_scanner_if_requested() -> Option<i32> {
    let mut arguments = std::env::args_os().skip(1);

    if arguments.next()? != scan::SCAN_ARGUMENT {
        return None;
    }

    let bundle = PathBuf::from(arguments.next()?);

    match scan::scan_bundle(&bundle) {
        Ok(classes) => {
            println!("{}", serde_json::to_string(&classes).unwrap_or_default());
            Some(0)
        }
        Err(err) => {
            eprintln!("{err}");
            Some(1)
        }
    }
}

/// Loads a plugin from the bundle at `path`. If the bundle contains more than one
/// plugin, `class_id` selects which one to load - otherwise, the first one is used.
#[tauri::command]
pub fn vst_load(
    app: AppHandle,
    host: State<'_, VstHost>,
    path: PathBuf,
    class_id: Option<String>,
) -> Result<InstanceInfo, String> {
    let path = if path.exists() {
        path
    } else {
        let name = path
            .file_stem()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        scan::find_equivalent(&path)
            .ok_or_else(|| format!("{name} is not installed on this computer."))?
    };

    let module = host.module(&path)?;
    let classes = module.classes();

    let class = match &class_id {
        Some(id) => classes.iter().find(|x| &x.id == id).or(classes.first()),
        None => classes.first(),
    };

    let class = class
        .cloned()
        .ok_or_else(|| format!("{} does not contain any plugins.", path.display()))?;

    let id = host.next_id.fetch_add(1, Ordering::Relaxed);
    let instance = PluginInstance::create(app, id, &module, path, class)?;
    let info = instance.info();

    host.instances
        .lock()
        .unwrap()
        .insert(id, Arc::new(instance));
    Ok(info)
}

/// Unloads a plugin, hiding its editor if it's shown.
#[tauri::command]
pub fn vst_unload(host: State<'_, VstHost>, instance: u32) {
    editor::hide(&host.editors, instance);

    // The plugin is shut down once its audio stream lets go of it as well.
    host.instances.lock().unwrap().remove(&instance);
}

/// Unloads all plugins. This should be called whenever the webview loads a page.
pub fn unload_all(app: &AppHandle) {
    let host = app.state::<VstHost>();
    let ids: Vec<u32> = host.instances.lock().unwrap().keys().copied().collect();

    for id in ids {
        vst_unload(host.clone(), id);
    }
}

/// Returns the parameters of a plugin.
#[tauri::command]
pub fn vst_parameters(host: State<'_, VstHost>, instance: u32) -> Result<Vec<Parameter>, String> {
    Ok(host.instance(instance)?.parameters())
}

/// Formats `value` the way the plugin would display the parameter `id`. Returns
/// `None` if the plugin can't do that.
#[tauri::command]
pub fn vst_parameter_text(
    host: State<'_, VstHost>,
    instance: u32,
    id: u32,
    value: f64,
) -> Result<Option<String>, String> {
    Ok(host.instance(instance)?.parameter_text(id, value))
}

/// Changes the value of a parameter right away. This is meant for changes made
/// by the user - automation is sent along with the audio stream instead.
#[tauri::command]
pub fn vst_edit_parameter(
    host: State<'_, VstHost>,
    instance: u32,
    id: u32,
    value: f64,
) -> Result<(), String> {
    host.instance(instance)?.edit_parameter(id, value);
    Ok(())
}

/// Represents the current value of a parameter, as returned by `vst_parameter_values`.
#[derive(Clone, Debug, serde::Serialize)]
pub struct ParameterValue {
    id: u32,
    value: f64,

    /// The value, formatted the way the plugin would display it, if the plugin can do that.
    text: Option<String>,
}

/// Returns the current values of the parameters with the given `ids`.
#[tauri::command]
pub fn vst_parameter_values(
    host: State<'_, VstHost>,
    instance: u32,
    ids: Vec<u32>,
) -> Result<Vec<ParameterValue>, String> {
    let instance = host.instance(instance)?;

    let values = ids
        .into_iter()
        .map(|id| {
            let value = instance.parameter_value(id);

            ParameterValue {
                id,
                value,
                text: instance.parameter_text(id, value),
            }
        })
        .collect();

    Ok(values)
}

/// Returns the state of a plugin, as raw bytes.
#[tauri::command]
pub fn vst_get_state(host: State<'_, VstHost>, instance: u32) -> Result<Response, String> {
    Ok(Response::new(host.instance(instance)?.state()))
}

/// Activates a plugin, so that it's ready to process audio at `sample_rate`. Audio
/// streams do this on their own, but plugins also expect to be active before their
/// editors are shown.
#[tauri::command]
pub fn vst_activate(
    host: State<'_, VstHost>,
    instance: u32,
    sample_rate: f64,
    offline: bool,
) -> Result<(), String> {
    host.instance(instance)?.prepare(sample_rate, offline)
}

/// Restores the state of a plugin. The state is passed as the raw body of the
/// request, and the instance ID in the `vst-instance` header.
#[tauri::command]
pub fn vst_set_state(host: State<'_, VstHost>, request: Request<'_>) -> Result<(), String> {
    let instance = request
        .headers()
        .get(INSTANCE_HEADER)
        .and_then(|x| x.to_str().ok())
        .and_then(|x| x.parse().ok())
        .ok_or("The request is missing a valid instance ID.")?;

    let InvokeBody::Raw(state) = request.body() else {
        return Err("The state has to be sent as raw bytes.".to_owned());
    };

    host.instance(instance)?.set_state(state)
}

/// Embeds the editor of a plugin in the main window. The editor stays hidden
/// until it's positioned with `vst_place_editor`.
#[tauri::command]
pub fn vst_show_editor(
    app: AppHandle,
    host: State<'_, VstHost>,
    instance: u32,
) -> Result<EditorSize, String> {
    let instance = host.instance(instance)?;
    editor::show(&app, &host.editors, &instance)
}

/// Captures a small image of the editor of a plugin. Returns `None` if the editor
/// can't be captured yet.
#[tauri::command]
pub fn vst_capture_editor(
    host: State<'_, VstHost>,
    instance: u32,
) -> Result<Option<EditorCapture>, String> {
    editor::capture(&host.editors, instance)
}

/// Positions the editor of a plugin over its node, opening it the first time it's
/// placed somewhere visible. Returns `false` if the editor isn't ready to be opened
/// yet, and has to be placed again.
///
/// `frame` is the area of the node reserved for the editor, and `clip` is the visible
/// part of that area, both in CSS pixels. `covers` are the areas of the page drawn over
/// the editor (like menus), which the editor leaves uncovered. `viewport_height` is
/// the height of the page.
#[tauri::command]
pub fn vst_place_editor(
    host: State<'_, VstHost>,
    instance: u32,
    frame: Rect,
    clip: Rect,
    covers: Vec<Rect>,
    viewport_height: f64,
) -> Result<bool, String> {
    editor::place(
        &host.editors,
        instance,
        frame,
        clip,
        &covers,
        viewport_height,
    )
}
