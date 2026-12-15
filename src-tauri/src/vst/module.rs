//! Loading of VST3 modules (`.vst3` bundles), and enumeration of the plugin
//! classes they provide.

use std::ffi::{c_char, c_void, CStr};
use std::path::Path;

use vst3::Steinberg::{
    kResultOk, IPluginFactory, IPluginFactory2, IPluginFactory2Trait, IPluginFactoryTrait,
    PClassInfo, PClassInfo2, PFactoryInfo, TUID,
};
use vst3::{ComPtr, Interface};

/// The category of classes that implement audio processors (`kVstAudioEffectClass`
/// in the VST3 SDK). Other classes, like edit controllers, can't be instantiated
/// on their own.
const AUDIO_MODULE_CLASS: &str = "Audio Module Class";

type GetPluginFactoryProc = unsafe extern "system" fn() -> *mut IPluginFactory;

/// Describes a class of plugins provided by a VST3 module.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassInfo {
    /// The class ID of the plugin, as returned by `tuid_to_string`.
    pub id: String,
    pub name: String,
    pub vendor: String,
    pub version: String,

    /// The VST3 sub-categories of the plugin, separated by `|` - for example,
    /// `Instrument|Synth` or `Fx|Delay`.
    pub sub_categories: String,
}

impl ClassInfo {
    /// Returns `true` if the plugin generates audio from notes.
    pub fn is_instrument(&self) -> bool {
        self.sub_categories.split('|').any(|x| x == "Instrument")
    }
}

/// A loaded VST3 module, which acts as a factory for plugin instances.
pub struct Module {
    factory: ComPtr<IPluginFactory>,

    // The library has to outlive the factory, so this has to be declared after it.
    #[cfg(target_os = "macos")]
    _bundle: core_foundation::bundle::CFBundle,

    #[cfg(not(target_os = "macos"))]
    _library: libloading::Library,
}

// The VST3 SDK requires factories to be callable from any thread.
unsafe impl Send for Module {}
unsafe impl Sync for Module {}

impl Module {
    /// Loads the module at `path`, which should point to a `.vst3` bundle (or, on
    /// Windows, to a legacy single-file `.vst3` DLL).
    pub fn load(path: &Path) -> Result<Module, String> {
        unsafe { Self::load_platform(path) }
    }

    #[cfg(target_os = "macos")]
    unsafe fn load_platform(path: &Path) -> Result<Module, String> {
        use core_foundation::base::TCFType;
        use core_foundation::bundle::{
            CFBundle, CFBundleLoadExecutableAndReturnError, CFBundleRef,
        };
        use core_foundation::error::CFError;
        use core_foundation::string::CFString;
        use core_foundation::url::CFURL;

        let url = CFURL::from_path(path, true)
            .ok_or_else(|| format!("{} is not a valid path.", path.display()))?;

        let bundle = CFBundle::new(url)
            .ok_or_else(|| format!("{} is not a valid bundle.", path.display()))?;

        // Loading the executable explicitly (rather than letting the first symbol
        // lookup do it) tells us why it failed - e.g. when the plugin was only built
        // for Intel Macs, and we're running natively on Apple Silicon.
        let mut error = std::ptr::null_mut();
        if CFBundleLoadExecutableAndReturnError(bundle.as_concrete_TypeRef(), &mut error) == 0 {
            let reason = if error.is_null() {
                "unknown error".to_owned()
            } else {
                CFError::wrap_under_create_rule(error)
                    .description()
                    .to_string()
            };

            return Err(format!("Could not load {}: {reason}", path.display()));
        }

        let entry = bundle.function_pointer_for_name(CFString::from_static_string("bundleEntry"));
        if !entry.is_null() {
            let entry: unsafe extern "C" fn(CFBundleRef) -> bool = std::mem::transmute(entry);
            if !entry(bundle.as_concrete_TypeRef()) {
                return Err(format!(
                    "The plugin at {} failed to initialize.",
                    path.display()
                ));
            }
        }

        let get_factory =
            bundle.function_pointer_for_name(CFString::from_static_string("GetPluginFactory"));

        if get_factory.is_null() {
            return Err(format!("{} is not a VST3 plugin.", path.display()));
        }

        let get_factory: GetPluginFactoryProc = std::mem::transmute(get_factory);
        let factory = ComPtr::from_raw(get_factory()).ok_or_else(|| {
            format!(
                "The plugin at {} did not provide a factory.",
                path.display()
            )
        })?;

        Ok(Module {
            factory,
            _bundle: bundle,
        })
    }

    #[cfg(not(target_os = "macos"))]
    unsafe fn load_platform(path: &Path) -> Result<Module, String> {
        let binary = binary_path(path)?;
        let library = libloading::Library::new(&binary)
            .map_err(|err| format!("Could not load {}: {err}", binary.display()))?;

        if !enter_module(&library, &binary) {
            return Err(format!(
                "The plugin at {} failed to initialize.",
                path.display()
            ));
        }

        let get_factory = library
            .get::<GetPluginFactoryProc>(b"GetPluginFactory\0")
            .map_err(|_| format!("{} is not a VST3 plugin.", path.display()))?;

        let factory = ComPtr::from_raw(get_factory()).ok_or_else(|| {
            format!(
                "The plugin at {} did not provide a factory.",
                path.display()
            )
        })?;

        Ok(Module {
            factory,
            _library: library,
        })
    }

    /// Returns all plugin classes that this module can create instances of.
    pub fn classes(&self) -> Vec<ClassInfo> {
        let factory = &self.factory;
        let factory2 = factory.cast::<IPluginFactory2>();

        let mut factory_info: PFactoryInfo = unsafe { std::mem::zeroed() };
        let factory_vendor = if unsafe { factory.getFactoryInfo(&mut factory_info) } == kResultOk {
            c_chars_to_string(&factory_info.vendor)
        } else {
            String::new()
        };

        let mut classes = Vec::new();
        let count = unsafe { factory.countClasses() };

        for index in 0..count {
            let info = if let Some(factory2) = &factory2 {
                let mut info: PClassInfo2 = unsafe { std::mem::zeroed() };
                if unsafe { factory2.getClassInfo2(index, &mut info) } != kResultOk {
                    continue;
                }

                if c_chars_to_string(&info.category) != AUDIO_MODULE_CLASS {
                    continue;
                }

                let vendor = c_chars_to_string(&info.vendor);

                ClassInfo {
                    id: tuid_to_string(&info.cid),
                    name: c_chars_to_string(&info.name),
                    vendor: if vendor.is_empty() {
                        factory_vendor.clone()
                    } else {
                        vendor
                    },
                    version: c_chars_to_string(&info.version),
                    sub_categories: c_chars_to_string(&info.subCategories),
                }
            } else {
                let mut info: PClassInfo = unsafe { std::mem::zeroed() };
                if unsafe { factory.getClassInfo(index, &mut info) } != kResultOk {
                    continue;
                }

                if c_chars_to_string(&info.category) != AUDIO_MODULE_CLASS {
                    continue;
                }

                ClassInfo {
                    id: tuid_to_string(&info.cid),
                    name: c_chars_to_string(&info.name),
                    vendor: factory_vendor.clone(),
                    version: String::new(),
                    sub_categories: String::new(),
                }
            };

            classes.push(info);
        }

        classes
    }

    /// Creates an instance of the class identified by `class_id`, returning its
    /// `I` interface.
    pub fn create_instance<I: Interface>(&self, class_id: &TUID) -> Option<ComPtr<I>> {
        let mut object: *mut c_void = std::ptr::null_mut();

        let result = unsafe {
            self.factory.createInstance(
                class_id.as_ptr(),
                I::IID.as_ptr() as *const c_char,
                &mut object,
            )
        };

        if result != kResultOk {
            return None;
        }

        unsafe { ComPtr::from_raw(object as *mut I) }
    }
}

/// Calls the platform-specific entry point of a module, if it has one. Returns
/// `false` if the module reported that it failed to initialize.
#[cfg(target_os = "windows")]
unsafe fn enter_module(library: &libloading::Library, _binary: &Path) -> bool {
    match library.get::<unsafe extern "system" fn() -> bool>(b"InitDll\0") {
        Ok(init) => init(),
        Err(_) => true,
    }
}

/// Calls the platform-specific entry point of a module, if it has one. Returns
/// `false` if the module reported that it failed to initialize.
#[cfg(target_os = "linux")]
unsafe fn enter_module(library: &libloading::Library, binary: &Path) -> bool {
    let Ok(entry) = library.get::<unsafe extern "C" fn(*mut c_void) -> bool>(b"ModuleEntry\0")
    else {
        return true;
    };

    // `ModuleEntry` expects the handle that `dlopen` returned for the library. We
    // can't get it out of `library` without consuming it, but opening an already
    // loaded library again gives us the same handle. This leaves the reference
    // count one higher than it should be, which is fine, as modules are never unloaded.
    match libloading::os::unix::Library::new(binary) {
        Ok(handle) => entry(handle.into_raw()),
        Err(_) => false,
    }
}

/// Gets the path to the binary inside a `.vst3` bundle, as described by
/// https://steinbergmedia.github.io/vst3_dev_portal/pages/Technical+Documentation/Locations+Format/Plugin+Format.html
#[cfg(not(target_os = "macos"))]
fn binary_path(bundle: &Path) -> Result<std::path::PathBuf, String> {
    // Older plugins for Windows are distributed as a single DLL with a .vst3 extension.
    if bundle.is_file() {
        return Ok(bundle.to_path_buf());
    }

    let name = bundle
        .file_stem()
        .ok_or_else(|| format!("{} is not a valid bundle path.", bundle.display()))?;

    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    let (architecture, extension) = ("x86_64-win", "vst3");

    #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
    let (architecture, extension) = ("arm64-win", "vst3");

    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    let (architecture, extension) = ("x86_64-linux", "so");

    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    let (architecture, extension) = ("aarch64-linux", "so");

    let binary = bundle
        .join("Contents")
        .join(architecture)
        .join(name)
        .with_extension(extension);

    if !binary.is_file() {
        return Err(format!(
            "{} does not contain a binary for this platform ({architecture}).",
            bundle.display()
        ));
    }

    Ok(binary)
}

/// Converts a class ID to a hex string. The string is the same on all platforms,
/// even though class IDs are laid out differently in memory on Windows. This
/// makes projects that reference plugins portable between operating systems.
pub fn tuid_to_string(tuid: &TUID) -> String {
    canonical_tuid_order(tuid)
        .iter()
        .map(|byte| format!("{byte:02X}"))
        .collect()
}

/// The inverse of `tuid_to_string`.
pub fn tuid_from_string(text: &str) -> Option<TUID> {
    if text.len() != 32 || !text.is_ascii() {
        return None;
    }

    let mut bytes = [0u8; 16];
    for (index, byte) in bytes.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&text[index * 2..index * 2 + 2], 16).ok()?;
    }

    // Reordering is its own inverse.
    let ordered = canonical_tuid_order(&bytes.map(|x| x as c_char));
    Some(ordered.map(|x| x as c_char))
}

/// On Windows, the first three fields of a class ID are stored in little-endian
/// order (as COM GUIDs are). Elsewhere, all bytes are stored in the order they
/// are written in. This returns the bytes in the latter order on all platforms.
fn canonical_tuid_order(tuid: &TUID) -> [u8; 16] {
    let bytes = tuid.map(|x| x as u8);

    if cfg!(target_os = "windows") {
        let [a0, a1, a2, a3, b0, b1, c0, c1, rest @ ..] = bytes;

        let mut ordered = [0u8; 16];
        ordered[..8].copy_from_slice(&[a3, a2, a1, a0, b1, b0, c1, c0]);
        ordered[8..].copy_from_slice(&rest);
        return ordered;
    }

    bytes
}

/// Converts a fixed-size, null-terminated C string buffer to a `String`.
pub fn c_chars_to_string(chars: &[c_char]) -> String {
    let bytes: Vec<u8> = chars
        .iter()
        .take_while(|&&x| x != 0)
        .map(|&x| x as u8)
        .collect();

    String::from_utf8_lossy(&bytes).into_owned()
}

/// Converts a fixed-size, null-terminated UTF-16 string buffer to a `String`.
pub fn utf16_to_string(chars: &[u16]) -> String {
    let length = chars.iter().position(|&x| x == 0).unwrap_or(chars.len());
    String::from_utf16_lossy(&chars[..length])
}

/// Copies `text` into a fixed-size UTF-16 string buffer, truncating it if needed.
/// The result is always null-terminated.
pub fn string_to_utf16(text: &str, buffer: &mut [u16]) {
    let capacity = buffer.len().saturating_sub(1);
    let mut length = 0;

    for (slot, unit) in buffer.iter_mut().zip(text.encode_utf16().take(capacity)) {
        *slot = unit;
        length += 1;
    }

    if let Some(terminator) = buffer.get_mut(length) {
        *terminator = 0;
    }
}

/// Converts a C string pointer to a `&str`, returning `None` if it is null or
/// not valid UTF-8.
pub unsafe fn c_str<'a>(ptr: *const c_char) -> Option<&'a str> {
    if ptr.is_null() {
        return None;
    }

    CStr::from_ptr(ptr).to_str().ok()
}
