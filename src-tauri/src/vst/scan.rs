//! Discovery of the VST3 plugins installed on the system.
//!
//! To list a plugin as an instrument or an effect, we have to know which one it
//! is before the user picks it. Newer bundles describe themselves in a
//! `moduleinfo.json` file. For all others, we have to load them - which runs
//! arbitrary code that might crash, so we do it in a separate process (Vestige
//! itself, started with `SCAN_ARGUMENT`), just like DAWs do. The results are
//! cached, so that each bundle is only loaded once.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant, UNIX_EPOCH};

use tauri::{AppHandle, Manager};
use vst3::Steinberg::Vst::BusDirections_::kInput;
use vst3::Steinberg::Vst::IComponent;
use vst3::Steinberg::Vst::IComponentTrait;
use vst3::Steinberg::Vst::MediaTypes_::kAudio;
use vst3::Steinberg::{kResultOk, IPluginBaseTrait};

use super::instance::host_context;
use super::module::{tuid_from_string, Module};

/// Bundles can be grouped into vendor folders (e.g. `VST3/Kilohearts/kHs Delay.vst3`),
/// but we don't want to walk arbitrarily deep directory trees.
const MAX_SEARCH_DEPTH: usize = 3;

/// Starting Vestige with this argument, followed by the path to a bundle, makes
/// it print the plugins in that bundle as JSON and exit.
pub const SCAN_ARGUMENT: &str = "--scan-vst3";

/// How long a bundle may take to load in a scanning process before we give up on it.
const SCAN_TIMEOUT: Duration = Duration::from_secs(20);

/// How many scanning processes run at the same time.
const SCAN_PROCESSES: usize = 4;

/// The name of the file in the app's cache directory that stores scan results.
const CACHE_FILE: &str = "vst3-plugins.json";

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PluginKind {
    Instrument,
    Effect,
}

/// A plugin class in a bundle, as found by scanning it.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScannedClass {
    pub id: String,
    pub name: String,
    pub kind: PluginKind,
}

/// A plugin installed on the system.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginEntry {
    pub path: PathBuf,
    pub class_id: String,
    pub name: String,
    pub kind: PluginKind,
}

/// What we know about a bundle from scanning it before.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
struct CachedBundle {
    /// The modification time of the bundle when it was scanned, in seconds since
    /// the Unix epoch. When the bundle changes, we scan it again.
    modified: u64,

    /// The plugins in the bundle, or `None` if it couldn't be loaded.
    classes: Option<Vec<ScannedClass>>,
}

/// Returns all plugins in the standard plugin locations, sorted by name. Bundles
/// that can't be loaded (e.g. because they were built for another CPU) are left out.
pub fn find_plugins(app: &AppHandle) -> Vec<PluginEntry> {
    // If the webview asks again while we're still scanning, the second call waits
    // for the first one, and then finds everything in the cache.
    static SCANNING: Mutex<()> = Mutex::new(());
    let _scanning = SCANNING.lock().unwrap_or_else(|x| x.into_inner());

    let cache_path = app.path().app_cache_dir().ok().map(|x| x.join(CACHE_FILE));
    let mut cache: HashMap<PathBuf, CachedBundle> = cache_path
        .as_ref()
        .and_then(|x| std::fs::read(x).ok())
        .and_then(|x| serde_json::from_slice(&x).ok())
        .unwrap_or_default();

    let mut found = Vec::new();
    let mut unscanned = Vec::new();

    for path in find_bundles() {
        let modified = modification_time(&path);

        if let Some(classes) = read_module_info(&path) {
            found.push((path, classes));
            continue;
        }

        match cache.get(&path) {
            Some(cached) if cached.modified == modified => {
                if let Some(classes) = &cached.classes {
                    found.push((path, classes.clone()));
                }
            }
            _ => unscanned.push((path, modified)),
        }
    }

    for (path, modified, classes) in scan_in_processes(unscanned) {
        if let Some(classes) = &classes {
            found.push((path.clone(), classes.clone()));
        }

        cache.insert(path, CachedBundle { modified, classes });
    }

    if let Some(cache_path) = cache_path {
        save_cache(&cache_path, &cache);
    }

    let mut plugins: Vec<PluginEntry> = found
        .into_iter()
        .flat_map(|(path, classes)| {
            classes.into_iter().map(move |class| PluginEntry {
                path: path.clone(),
                class_id: class.id,
                name: class.name,
                kind: class.kind,
            })
        })
        .collect();

    plugins.sort_by_key(|x| x.name.to_lowercase());
    plugins
}

/// Looks for an installed bundle with the same file name as `path`. Projects
/// store absolute paths to plugins, which might differ between computers.
pub fn find_equivalent(path: &Path) -> Option<PathBuf> {
    let file_name = path.file_name()?;
    find_bundles()
        .into_iter()
        .find(|x| x.file_name() == Some(file_name))
}

/// Lists the plugins in the bundle at `path`, loading it in this process. This
/// is what scanning processes do.
pub fn scan_bundle(path: &Path) -> Result<Vec<ScannedClass>, String> {
    let module = Module::load(path)?;
    let mut classes = Vec::new();

    for class in module.classes() {
        let instrument = class.is_instrument() || has_no_audio_inputs(&module, &class.id);

        classes.push(ScannedClass {
            id: class.id,
            name: class.name,
            kind: if instrument {
                PluginKind::Instrument
            } else {
                PluginKind::Effect
            },
        });
    }

    Ok(classes)
}

/// Some plugins don't say that they're instruments in their sub-categories, but
/// anything without an audio input can only be one.
fn has_no_audio_inputs(module: &Module, class_id: &str) -> bool {
    let Some(tuid) = tuid_from_string(class_id) else {
        return false;
    };

    let Some(component) = module.create_instance::<IComponent>(&tuid) else {
        return false;
    };

    unsafe {
        if component.initialize(host_context()) != kResultOk {
            return false;
        }

        let inputs = component.getBusCount(kAudio as i32, kInput as i32);
        component.terminate();
        inputs == 0
    }
}

/// Scans each bundle in a separate process, a few at a time. Returns the
/// bundles along with their plugins, or `None` for bundles that couldn't be loaded.
fn scan_in_processes(
    bundles: Vec<(PathBuf, u64)>,
) -> Vec<(PathBuf, u64, Option<Vec<ScannedClass>>)> {
    if bundles.is_empty() {
        return Vec::new();
    }

    let Ok(executable) = std::env::current_exe() else {
        log::error!("Could not find the executable of Vestige to scan plugins with.");
        return Vec::new();
    };

    let queue = Mutex::new(bundles);
    let results = Mutex::new(Vec::new());

    std::thread::scope(|scope| {
        for _ in 0..SCAN_PROCESSES {
            scope.spawn(|| loop {
                let Some((path, modified)) = queue.lock().unwrap().pop() else {
                    break;
                };

                let classes = scan_in_process(&executable, &path);
                results.lock().unwrap().push((path, modified, classes));
            });
        }
    });

    results.into_inner().unwrap()
}

fn scan_in_process(executable: &Path, bundle: &Path) -> Option<Vec<ScannedClass>> {
    let mut child = Command::new(executable)
        .arg(SCAN_ARGUMENT)
        .arg(bundle)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let deadline = Instant::now() + SCAN_TIMEOUT;

    let status = loop {
        if let Some(status) = child.try_wait().ok()? {
            break status;
        }

        if Instant::now() > deadline {
            log::warn!("Scanning {} took too long - skipping it.", bundle.display());
            let _ = child.kill();
            return None;
        }

        std::thread::sleep(Duration::from_millis(20));
    };

    if !status.success() {
        log::warn!("{} could not be scanned - skipping it.", bundle.display());
        return None;
    }

    let mut output = Vec::new();
    child.stdout.take()?.read_to_end(&mut output).ok()?;
    serde_json::from_slice(&output).ok()
}

fn save_cache(path: &Path, cache: &HashMap<PathBuf, CachedBundle>) {
    let saved = path
        .parent()
        .map_or(Ok(()), std::fs::create_dir_all)
        .and_then(|_| std::fs::write(path, serde_json::to_vec(cache).unwrap_or_default()));

    if let Err(err) = saved {
        log::warn!("Could not save the list of scanned plugins: {err}");
    }
}

fn modification_time(path: &Path) -> u64 {
    std::fs::metadata(path)
        .and_then(|x| x.modified())
        .ok()
        .and_then(|x| x.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |x| x.as_secs())
}

/// Returns the paths of all VST3 bundles in the standard plugin locations.
fn find_bundles() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    for directory in search_directories() {
        collect_bundles(&directory, 0, &mut paths);
    }

    paths.sort();
    paths.dedup();
    paths
}

/// The standard VST3 locations, as described by
/// https://steinbergmedia.github.io/vst3_dev_portal/pages/Technical+Documentation/Locations+Format/Plugin+Locations.html
fn search_directories() -> Vec<PathBuf> {
    let from_env =
        |name: &str, suffix: &str| std::env::var_os(name).map(|x| PathBuf::from(x).join(suffix));

    if cfg!(target_os = "macos") {
        [
            Some(PathBuf::from("/Library/Audio/Plug-Ins/VST3")),
            from_env("HOME", "Library/Audio/Plug-Ins/VST3"),
        ]
        .into_iter()
        .flatten()
        .collect()
    } else if cfg!(target_os = "windows") {
        [
            from_env("COMMONPROGRAMFILES", "VST3"),
            from_env("LOCALAPPDATA", "Programs\\Common\\VST3"),
        ]
        .into_iter()
        .flatten()
        .collect()
    } else {
        [
            from_env("HOME", ".vst3"),
            Some(PathBuf::from("/usr/lib/vst3")),
            Some(PathBuf::from("/usr/local/lib/vst3")),
        ]
        .into_iter()
        .flatten()
        .collect()
    }
}

fn collect_bundles(directory: &Path, depth: usize, bundles: &mut Vec<PathBuf>) {
    if depth > MAX_SEARCH_DEPTH {
        return;
    }

    // Some folders can't be read without elevated permissions - we just skip those.
    let Ok(entries) = std::fs::read_dir(directory) else {
        return;
    };

    for entry in entries.flatten() {
        let path = entry.path();

        if path
            .extension()
            .is_some_and(|x| x.eq_ignore_ascii_case("vst3"))
        {
            bundles.push(path);
        } else if path.is_dir() {
            collect_bundles(&path, depth + 1, bundles);
        }
    }
}

/// Reads the plugins in a bundle from its `moduleinfo.json` file, as described by
/// https://steinbergmedia.github.io/vst3_dev_portal/pages/Technical+Documentation/VST+Module+Architecture/ModuleInfo-JSON.html
/// Returns `None` if the file is missing, or doesn't tell us the kind of a plugin.
fn read_module_info(bundle: &Path) -> Option<Vec<ScannedClass>> {
    let contents = bundle.join("Contents");

    // The specification places the file in `Resources`, but some vendors put it
    // directly in `Contents`.
    let text = std::fs::read_to_string(contents.join("Resources").join("moduleinfo.json"))
        .or_else(|_| std::fs::read_to_string(contents.join("moduleinfo.json")))
        .ok()?;

    // The files are allowed to have trailing commas, so they're not valid JSON.
    let info: serde_json::Value = json5::from_str(&text).ok()?;

    let audio_classes = info
        .get("Classes")?
        .as_array()?
        .iter()
        .filter(|x| x.get("Category").and_then(|x| x.as_str()) == Some("Audio Module Class"));

    let mut classes = Vec::new();

    for class in audio_classes {
        let has_sub_category = |name: &str| {
            class
                .get("Sub Categories")
                .and_then(|x| x.as_array())
                .is_some_and(|x| x.iter().any(|x| x.as_str() == Some(name)))
        };

        let kind = if has_sub_category("Instrument") {
            PluginKind::Instrument
        } else if has_sub_category("Fx") {
            PluginKind::Effect
        } else {
            return None;
        };

        classes.push(ScannedClass {
            id: class.get("CID")?.as_str()?.to_owned(),
            name: class.get("Name")?.as_str()?.to_owned(),
            kind,
        });
    }

    Some(classes)
}
