//! Instances of VST3 plugins, and everything needed to process audio with them.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter};
use vst3::Steinberg::Vst::BusDirections_::{kInput, kOutput};
use vst3::Steinberg::Vst::MediaTypes_::{kAudio, kEvent};
use vst3::Steinberg::Vst::ParameterInfo_::ParameterFlags_::{kCanAutomate, kIsHidden, kIsReadOnly};
use vst3::Steinberg::Vst::ProcessContext_::StatesAndFlags_::{
    kBarPositionValid, kContTimeValid, kPlaying, kProjectTimeMusicValid, kTempoValid, kTimeSigValid,
};
use vst3::Steinberg::Vst::ProcessModes_::{kOffline, kRealtime};
use vst3::Steinberg::Vst::RestartFlags_::{kParamTitlesChanged, kParamValuesChanged};
use vst3::Steinberg::Vst::SpeakerArr::kStereo;
use vst3::Steinberg::Vst::SymbolicSampleSizes_::kSample32;
use vst3::Steinberg::Vst::{
    AudioBusBuffers, AudioBusBuffers__type0, Event, Event_, Event__type0, IAudioProcessor,
    IAudioProcessorTrait, IComponent, IComponentHandler, IComponentHandlerTrait, IComponentTrait,
    IConnectionPoint, IConnectionPointTrait, IEditController, IEditControllerTrait, IEventList,
    IParameterChanges, NoteOffEvent, NoteOnEvent, ParamID, ParamValue, ProcessContext, ProcessData,
    ProcessSetup, SpeakerArrangement, String128,
};
use vst3::Steinberg::{
    kResultOk, kResultTrue, tresult, FUnknown, IBStream, IPluginBaseTrait, TUID,
};
use vst3::{Class, ComPtr, ComWrapper};

use super::host::{EventList, HostApplication, MemoryStream, ParameterChanges};
use super::module::{tuid_from_string, utf16_to_string, ClassInfo, Module};

/// The largest number of frames that will be passed to a plugin in a single
/// `process` call. Longer blocks have to be split up by the caller.
pub const MAX_BLOCK_SIZE: usize = 4096;

/// The number of silent blocks processed after a plugin is activated, and their
/// length in frames. See `PluginInstance::prepare`.
const PRE_ROLL_BLOCKS: usize = 4;
const PRE_ROLL_BLOCK_SIZE: usize = 512;

/// If no block was processed for this long, we assume no audio is being streamed.
const IDLE_AFTER: Duration = Duration::from_millis(100);

/// The length of the blocks processed by `process_idle_block`, in frames.
const IDLE_BLOCK_SIZE: usize = 128;

/// Vestige doesn't have a notion of tempo, but many plugins (e.g. tempo-synced
/// delays and LFOs) need one, so we report a fixed tempo to them.
const TEMPO_BPM: f64 = 120.0;

/// The event emitted to the webview when the user changes a parameter in a
/// plugin's own editor.
const PARAMETER_EDITED_EVENT: &str = "vst-parameter-edited";

/// The event emitted to the webview when a plugin changes the names or values
/// of its parameters on its own (e.g. when the user loads a preset).
const PARAMETERS_CHANGED_EVENT: &str = "vst-parameters-changed";

/// A plugin parameter that can be automated.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Parameter {
    pub id: ParamID,
    pub name: String,
    pub units: String,

    /// The number of discrete steps the parameter has. `0` means that the
    /// parameter is continuous.
    pub step_count: i32,

    pub default_value: ParamValue,
    pub value: ParamValue,
}

/// Describes a loaded plugin instance to the webview.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceInfo {
    pub id: u32,
    pub path: PathBuf,
    pub class: ClassInfo,
    pub instrument: bool,
    pub parameters: Vec<Parameter>,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ParameterEdited {
    instance: u32,
    id: ParamID,
    value: ParamValue,
}

/// An event that happens at `offset` samples into a processing block.
#[derive(Clone, Copy, Debug)]
pub enum ProcessEvent {
    NoteOn {
        offset: i32,
        pitch: i16,
        velocity: f32,
    },
    NoteOff {
        offset: i32,
        pitch: i16,
    },
    Parameter {
        offset: i32,
        id: ParamID,
        value: ParamValue,
    },
}

/// State shared between a plugin instance and its component handler, which may
/// be called by the plugin from any thread.
#[derive(Default)]
struct Shared {
    /// Parameter changes made outside of audio processing (in the editor of the
    /// plugin, or with the sliders in Vestige), which the processor part of the
    /// plugin still has to be told about.
    pending_changes: Mutex<Vec<(ParamID, ParamValue)>>,

    /// Parameter changes made by Vestige (e.g. via automation), which the editor
    /// part of the plugin still has to be told about.
    controller_updates: Mutex<HashMap<ParamID, ParamValue>>,
}

/// Receives notifications from the edit controller of a plugin.
struct ComponentHandler {
    instance: u32,
    app: AppHandle,
    shared: Arc<Shared>,
}

impl Class for ComponentHandler {
    type Interfaces = (IComponentHandler,);
}

impl IComponentHandlerTrait for ComponentHandler {
    unsafe fn beginEdit(&self, _id: ParamID) -> tresult {
        kResultOk
    }

    unsafe fn performEdit(&self, id: ParamID, value: ParamValue) -> tresult {
        self.shared
            .pending_changes
            .lock()
            .unwrap()
            .push((id, value));

        let payload = ParameterEdited {
            instance: self.instance,
            id,
            value,
        };

        if let Err(err) = self.app.emit(PARAMETER_EDITED_EVENT, payload) {
            log::warn!("Could not notify the webview about a parameter change: {err}");
        }

        kResultOk
    }

    unsafe fn endEdit(&self, _id: ParamID) -> tresult {
        kResultOk
    }

    unsafe fn restartComponent(&self, flags: i32) -> tresult {
        if flags & (kParamValuesChanged | kParamTitlesChanged) != 0 {
            if let Err(err) = self.app.emit(PARAMETERS_CHANGED_EVENT, self.instance) {
                log::warn!("Could not notify the webview about changed parameters: {err}");
            }
        }

        kResultOk
    }
}

#[derive(Clone, Copy, PartialEq)]
struct Setup {
    sample_rate: f64,
    offline: bool,
}

/// Everything that the audio thread touches while processing.
struct Processing {
    setup: Option<Setup>,

    /// The number of channels of each input bus, in the order the plugin reports them.
    input_channels: Vec<usize>,

    /// Buffers for each channel of each audio bus, indexed by `[bus][channel]`.
    input_buffers: Vec<Vec<Vec<f32>>>,
    output_buffers: Vec<Vec<Vec<f32>>>,

    accepts_events: bool,

    /// The number of samples processed since processing was set up.
    position: i64,

    /// When the last block was processed.
    last_block: Option<Instant>,
}

/// The COM objects that make up a plugin instance.
struct Plugin {
    component: ComPtr<IComponent>,
    processor: ComPtr<IAudioProcessor>,
    controller: ComPtr<IEditController>,

    /// `true` if the controller is a separate object from the component. Simpler
    /// plugins implement both interfaces on the same object.
    separate_controller: bool,

    /// The connection points of the component and the controller, which let them
    /// communicate with each other.
    connection: Option<(ComPtr<IConnectionPoint>, ComPtr<IConnectionPoint>)>,

    handler: ComWrapper<ComponentHandler>,
    processing: Mutex<Processing>,
}

impl Plugin {
    /// Shuts down the plugin. Has to be called on the main thread.
    fn terminate(self) {
        unsafe {
            if self.processing.lock().unwrap().setup.is_some() {
                self.processor.setProcessing(0);
                self.component.setActive(0);
            }

            if let Some((component, controller)) = &self.connection {
                component.disconnect(controller.as_ptr());
                controller.disconnect(component.as_ptr());
            }

            self.controller.setComponentHandler(std::ptr::null_mut());

            if self.separate_controller {
                self.controller.terminate();
            }

            self.component.terminate();
        }

        // The handler has to outlive the controller, as it could otherwise be
        // called after being released.
        drop(self.handler);
    }
}

/// A loaded VST3 plugin. All methods, unless noted otherwise, have to be called
/// on the main thread, as plugins usually aren't thread-safe outside of audio processing.
pub struct PluginInstance {
    pub id: u32,
    pub path: PathBuf,
    pub class: ClassInfo,

    app: AppHandle,
    shared: Arc<Shared>,

    // This is only `None` while dropping.
    plugin: Option<Plugin>,
}

impl PluginInstance {
    /// Creates an instance of the plugin class `class` from `module`.
    pub fn create(
        app: AppHandle,
        id: u32,
        module: &Module,
        path: PathBuf,
        class: ClassInfo,
    ) -> Result<PluginInstance, String> {
        let class_id = tuid_from_string(&class.id)
            .ok_or_else(|| format!("{} is not a valid class ID.", class.id))?;

        let host = host_context();
        let shared = Arc::new(Shared::default());

        let component = module
            .create_instance::<IComponent>(&class_id)
            .ok_or_else(|| format!("Could not create an instance of {}.", class.name))?;

        if unsafe { component.initialize(host) } != kResultOk {
            return Err(format!("{} failed to initialize.", class.name));
        }

        let processor = component
            .cast::<IAudioProcessor>()
            .ok_or_else(|| format!("{} is not an audio processor.", class.name))?;

        let (controller, separate_controller) = match component.cast::<IEditController>() {
            Some(controller) => (controller, false),
            None => (create_controller(module, &component, &class)?, true),
        };

        let connection = if separate_controller {
            connect(&component, &controller)
        } else {
            None
        };

        let handler = ComWrapper::new(ComponentHandler {
            instance: id,
            app: app.clone(),
            shared: shared.clone(),
        });

        unsafe {
            let handler_ptr = handler.as_com_ref::<IComponentHandler>().unwrap().as_ptr();
            controller.setComponentHandler(handler_ptr);
        }

        let plugin = Plugin {
            processing: Mutex::new(configure_buses(&component, &processor)),
            component,
            processor,
            controller,
            separate_controller,
            connection,
            handler,
        };

        // The controller has to know about the initial state of the component, so
        // that e.g. its parameters show the correct values.
        let component_state = ComWrapper::new(MemoryStream::default());
        unsafe {
            if plugin.component.getState(stream_ptr(&component_state)) == kResultOk {
                component_state.rewind();
                plugin
                    .controller
                    .setComponentState(stream_ptr(&component_state));
            }
        }

        Ok(PluginInstance {
            id,
            path,
            class,
            app,
            shared,
            plugin: Some(plugin),
        })
    }

    fn plugin(&self) -> &Plugin {
        self.plugin.as_ref().unwrap()
    }

    /// Returns `true` if the plugin generates audio from notes, and `false` if it
    /// processes incoming audio.
    pub fn is_instrument(&self) -> bool {
        let audio_inputs = unsafe {
            self.plugin()
                .component
                .getBusCount(kAudio as i32, kInput as i32)
        };
        self.class.is_instrument() || audio_inputs == 0
    }

    pub fn info(&self) -> InstanceInfo {
        InstanceInfo {
            id: self.id,
            path: self.path.clone(),
            class: self.class.clone(),
            instrument: self.is_instrument(),
            parameters: self.parameters(),
        }
    }

    pub fn controller(&self) -> &ComPtr<IEditController> {
        &self.plugin().controller
    }

    /// Returns all parameters of the plugin that can be automated.
    pub fn parameters(&self) -> Vec<Parameter> {
        let controller = &self.plugin().controller;
        let count = unsafe { controller.getParameterCount() };

        let mut parameters = Vec::new();
        for index in 0..count {
            let mut info: vst3::Steinberg::Vst::ParameterInfo = unsafe { std::mem::zeroed() };
            if unsafe { controller.getParameterInfo(index, &mut info) } != kResultOk {
                continue;
            }

            let automatable = info.flags & kCanAutomate != 0;
            let hidden = info.flags & (kIsHidden | kIsReadOnly) != 0;
            if !automatable || hidden {
                continue;
            }

            parameters.push(Parameter {
                id: info.id,
                name: utf16_to_string(&info.title),
                units: utf16_to_string(&info.units),
                step_count: info.stepCount,
                default_value: info.defaultNormalizedValue,
                value: unsafe { controller.getParamNormalized(info.id) },
            });
        }

        parameters
    }

    /// Changes the value of the parameter `id` right away. To change it at a
    /// specific point in the audio stream, use `ProcessEvent::Parameter` instead.
    pub fn edit_parameter(&self, id: ParamID, value: ParamValue) {
        unsafe { self.plugin().controller.setParamNormalized(id, value) };
        self.shared
            .pending_changes
            .lock()
            .unwrap()
            .push((id, value));

        // Otherwise, the processor wouldn't hear about the change until playback
        // starts again. JUCE plugins only update their editors once the processor
        // applies a change.
        self.process_idle_block();
    }

    /// Processes a short block of silence if no audio is being streamed (e.g.
    /// because Vestige is stopped). Does nothing for instances that render offline.
    pub fn process_idle_block(&self) {
        let processing = self.plugin().processing.lock().unwrap();
        let streaming = processing
            .last_block
            .is_some_and(|x| x.elapsed() < IDLE_AFTER);

        let offline = processing.setup.is_some_and(|x| x.offline);
        drop(processing);

        if streaming || offline {
            return;
        }

        // We report that we're not playing, which makes JUCE plugins apply
        // changes from `setParamNormalized` right away.
        let silence = vec![0.0; IDLE_BLOCK_SIZE * 2];
        let mut output = vec![0.0; IDLE_BLOCK_SIZE * 2];
        self.process_block(IDLE_BLOCK_SIZE, &silence, &[], &mut output, false);
    }

    /// Returns the current normalized value of the parameter `id`.
    pub fn parameter_value(&self, id: ParamID) -> ParamValue {
        unsafe { self.plugin().controller.getParamNormalized(id) }
    }

    /// Formats a normalized value of the parameter `id` the way the plugin would
    /// display it, e.g. `-6.0` for a parameter measured in decibels.
    pub fn parameter_text(&self, id: ParamID, value: ParamValue) -> Option<String> {
        let mut text: String128 = [0; 128];

        let result = unsafe {
            self.plugin()
                .controller
                .getParamStringByValue(id, value, &mut text)
        };

        if result != kResultOk {
            return None;
        }

        Some(utf16_to_string(&text))
    }

    /// Serializes the state of the plugin, in a format that `set_state` accepts.
    pub fn state(&self) -> Vec<u8> {
        let plugin = self.plugin();

        let component_state = ComWrapper::new(MemoryStream::default());
        let controller_state = ComWrapper::new(MemoryStream::default());

        unsafe {
            plugin.component.getState(stream_ptr(&component_state));
            plugin.controller.getState(stream_ptr(&controller_state));
        }

        encode_state(&component_state.to_bytes(), &controller_state.to_bytes())
    }

    /// Restores the state previously returned by `state`.
    pub fn set_state(&self, state: &[u8]) -> Result<(), String> {
        let (component_bytes, controller_bytes) =
            decode_state(state).ok_or("The saved state of the plugin is corrupted.")?;

        let plugin = self.plugin();

        // We don't want the state to change in the middle of processing a block.
        let _processing = plugin.processing.lock().unwrap();

        let component_state = ComWrapper::new(MemoryStream::from_bytes(component_bytes.to_vec()));
        let controller_state = ComWrapper::new(MemoryStream::from_bytes(controller_bytes.to_vec()));

        unsafe {
            if plugin.component.setState(stream_ptr(&component_state)) != kResultOk {
                return Err(format!(
                    "{} could not restore its saved state.",
                    self.class.name
                ));
            }

            component_state.rewind();
            plugin
                .controller
                .setComponentState(stream_ptr(&component_state));

            if !controller_bytes.is_empty() {
                plugin.controller.setState(stream_ptr(&controller_state));
            }
        }

        Ok(())
    }

    /// Prepares the plugin to process audio with the given sample rate. If
    /// `offline` is `true`, the plugin is told that it's not processing in real-time,
    /// which some plugins use to switch to higher-quality algorithms.
    pub fn prepare(&self, sample_rate: f64, offline: bool) -> Result<(), String> {
        let plugin = self.plugin();
        let mut processing = plugin.processing.lock().unwrap();

        let setup = Setup {
            sample_rate,
            offline,
        };
        if processing.setup == Some(setup) {
            processing.position = 0;
            return Ok(());
        }

        unsafe {
            if processing.setup.take().is_some() {
                plugin.processor.setProcessing(0);
                plugin.component.setActive(0);
            }

            let mut process_setup = ProcessSetup {
                processMode: if offline { kOffline } else { kRealtime } as i32,
                symbolicSampleSize: kSample32 as i32,
                maxSamplesPerBlock: MAX_BLOCK_SIZE as i32,
                sampleRate: sample_rate,
            };

            if plugin.processor.setupProcessing(&mut process_setup) != kResultOk {
                return Err(format!(
                    "{} does not support processing audio at {sample_rate} Hz.",
                    self.class.name
                ));
            }

            if plugin.component.setActive(1) != kResultOk {
                return Err(format!("{} could not be activated.", self.class.name));
            }

            // Not all plugins implement this, so we ignore the result.
            plugin.processor.setProcessing(1);
        }

        processing.setup = Some(setup);
        drop(processing);

        // Some plugins ignore events in the first blocks they process after being
        // activated. We get those out of the way with silence, so that notes at the
        // very start of a render aren't lost.
        let silence = vec![0.0; PRE_ROLL_BLOCK_SIZE * 2];
        let mut output = vec![0.0; PRE_ROLL_BLOCK_SIZE * 2];

        for _ in 0..PRE_ROLL_BLOCKS {
            self.process_block(PRE_ROLL_BLOCK_SIZE, &silence, &[], &mut output, false);
        }

        plugin.processing.lock().unwrap().position = 0;
        Ok(())
    }

    /// Processes one block of stereo audio. `input` and `output` hold the left
    /// channel, followed by the right one, and have to be `2 * frames` long.
    ///
    /// Unlike other methods, this one is meant to be called from an audio thread.
    pub fn process(
        &self,
        frames: usize,
        input: &[f32],
        events: &[ProcessEvent],
        output: &mut [f32],
    ) {
        self.process_block(frames, input, events, output, true);
    }

    /// Like `process`, but `playing` tells the plugin whether playback is running.
    fn process_block(
        &self,
        frames: usize,
        input: &[f32],
        events: &[ProcessEvent],
        output: &mut [f32],
        playing: bool,
    ) {
        output.fill(0.0);

        let plugin = self.plugin();
        let mut processing = plugin.processing.lock().unwrap();
        let processing = &mut *processing;

        let Some(setup) = processing.setup else {
            return;
        };

        let frames = frames.min(MAX_BLOCK_SIZE);
        let (input_left, input_right) = input.split_at(input.len() / 2);

        // First, we copy the input into the buffers of the main input bus. If the
        // plugin only accepts mono input, we mix our stereo input down. All other
        // buses (like side-chains) are always silent.
        for (bus, channels) in processing.input_buffers.iter_mut().enumerate() {
            for (channel, buffer) in channels.iter_mut().enumerate() {
                let buffer = &mut buffer[..frames];

                match (bus, channel, processing.input_channels[bus]) {
                    (0, 0, 1) => {
                        for (index, sample) in buffer.iter_mut().enumerate() {
                            *sample = (input_left[index] + input_right[index]) * 0.5;
                        }
                    }
                    (0, 0, _) => buffer.copy_from_slice(&input_left[..frames]),
                    (0, 1, _) => buffer.copy_from_slice(&input_right[..frames]),
                    _ => buffer.fill(0.0),
                }
            }
        }

        let mut input_pointers = channel_pointers(&mut processing.input_buffers);
        let mut output_pointers = channel_pointers(&mut processing.output_buffers);
        let mut inputs = bus_buffers(&mut input_pointers);
        let mut outputs = bus_buffers(&mut output_pointers);

        // Then, we gather all events and parameter changes for this block. Changes
        // made by Vestige also have to be forwarded to the editor of the plugin, so
        // that it can show them.
        let note_events = events.iter().filter_map(note_event).collect();
        let input_events = ComWrapper::new(EventList::new(note_events));
        let output_events = ComWrapper::new(EventList::default());

        let input_changes = ComWrapper::new(ParameterChanges::default());
        let output_changes = ComWrapper::new(ParameterChanges::default());

        for (id, value) in self.shared.pending_changes.lock().unwrap().drain(..) {
            input_changes.add(id, 0, value);
        }

        let mut automated = Vec::new();
        for event in events {
            if let ProcessEvent::Parameter { offset, id, value } = *event {
                input_changes.add(id, offset.clamp(0, frames as i32 - 1), value);
                automated.push((id, value));
            }
        }

        if !automated.is_empty() {
            self.update_controller(automated);
        }

        let mut context = process_context(setup.sample_rate, processing.position, playing);

        let mut data = ProcessData {
            processMode: if setup.offline { kOffline } else { kRealtime } as i32,
            symbolicSampleSize: kSample32 as i32,
            numSamples: frames as i32,
            numInputs: inputs.len() as i32,
            numOutputs: outputs.len() as i32,
            inputs: inputs.as_mut_ptr(),
            outputs: outputs.as_mut_ptr(),
            inputParameterChanges: input_changes
                .as_com_ref::<IParameterChanges>()
                .unwrap()
                .as_ptr(),
            outputParameterChanges: output_changes
                .as_com_ref::<IParameterChanges>()
                .unwrap()
                .as_ptr(),
            inputEvents: if processing.accepts_events {
                input_events.as_com_ref::<IEventList>().unwrap().as_ptr()
            } else {
                std::ptr::null_mut()
            },
            outputEvents: output_events.as_com_ref::<IEventList>().unwrap().as_ptr(),
            processContext: &mut context,
        };

        unsafe { plugin.processor.process(&mut data) };
        processing.position += frames as i64;
        processing.last_block = Some(Instant::now());

        // Finally, we copy the main output bus to our output. Mono output is
        // played on both channels.
        let (output_left, output_right) = output.split_at_mut(output.len() / 2);

        if let Some(main_output) = processing.output_buffers.first() {
            let left = main_output.first();
            let right = main_output.get(1).or(left);

            if let (Some(left), Some(right)) = (left, right) {
                output_left[..frames].copy_from_slice(&left[..frames]);
                output_right[..frames].copy_from_slice(&right[..frames]);
            }
        }
    }

    /// Queues parameter changes made by Vestige to be shown in the editor of the
    /// plugin. The editor runs on the main thread, so we coalesce the changes and
    /// apply them there.
    fn update_controller(&self, changes: Vec<(ParamID, ParamValue)>) {
        let mut updates = self.shared.controller_updates.lock().unwrap();
        let already_scheduled = !updates.is_empty();

        updates.extend(changes);

        if already_scheduled {
            return;
        }

        let controller = self.plugin().controller.clone();
        let shared = self.shared.clone();

        let result = self.app.run_on_main_thread(move || {
            let updates = std::mem::take(&mut *shared.controller_updates.lock().unwrap());

            for (id, value) in updates {
                unsafe { controller.setParamNormalized(id, value) };
            }
        });

        if let Err(err) = result {
            log::warn!("Could not schedule a parameter update for the plugin editor: {err}");
        }
    }
}

impl Drop for PluginInstance {
    fn drop(&mut self) {
        let Some(plugin) = self.plugin.take() else {
            return;
        };

        // The last reference to an instance might be dropped on an audio thread,
        // but plugins have to be shut down on the main thread.
        let id = self.id;
        let result = self.app.run_on_main_thread(move || plugin.terminate());

        if let Err(err) = result {
            log::error!("Could not shut down plugin instance {id}: {err}");
        }
    }
}

/// Returns the host context that is passed to all plugins.
pub(super) fn host_context() -> *mut FUnknown {
    static HOST: std::sync::OnceLock<ComWrapper<HostApplication>> = std::sync::OnceLock::new();

    HOST.get_or_init(|| ComWrapper::new(HostApplication))
        .as_com_ref::<FUnknown>()
        .unwrap()
        .as_ptr()
}

fn stream_ptr(stream: &ComWrapper<MemoryStream>) -> *mut IBStream {
    stream.as_com_ref::<IBStream>().unwrap().as_ptr()
}

/// Creates and initializes the edit controller of a plugin whose controller is
/// separate from its component.
fn create_controller(
    module: &Module,
    component: &ComPtr<IComponent>,
    class: &ClassInfo,
) -> Result<ComPtr<IEditController>, String> {
    let mut controller_id: TUID = [0; 16];

    if unsafe { component.getControllerClassId(&mut controller_id) } != kResultTrue {
        return Err(format!("{} does not have an edit controller.", class.name));
    }

    let controller = module
        .create_instance::<IEditController>(&controller_id)
        .ok_or_else(|| format!("Could not create the edit controller of {}.", class.name))?;

    if unsafe { controller.initialize(host_context()) } != kResultOk {
        return Err(format!(
            "The edit controller of {} failed to initialize.",
            class.name
        ));
    }

    Ok(controller)
}

/// Connects the component and the controller of a plugin to each other, so
/// that they can exchange messages.
fn connect(
    component: &ComPtr<IComponent>,
    controller: &ComPtr<IEditController>,
) -> Option<(ComPtr<IConnectionPoint>, ComPtr<IConnectionPoint>)> {
    let component_point = component.cast::<IConnectionPoint>()?;
    let controller_point = controller.cast::<IConnectionPoint>()?;

    unsafe {
        component_point.connect(controller_point.as_ptr());
        controller_point.connect(component_point.as_ptr());
    }

    Some((component_point, controller_point))
}

/// Asks the plugin to use stereo main buses, activates them, and allocates
/// buffers for whatever bus layout the plugin ended up with.
fn configure_buses(
    component: &ComPtr<IComponent>,
    processor: &ComPtr<IAudioProcessor>,
) -> Processing {
    let arrangements = |direction| -> Vec<SpeakerArrangement> {
        let count = unsafe { component.getBusCount(kAudio as i32, direction) };

        (0..count)
            .map(|index| {
                let mut arrangement = 0;
                unsafe { processor.getBusArrangement(direction, index, &mut arrangement) };
                arrangement
            })
            .collect()
    };

    let mut inputs = arrangements(kInput as i32);
    let mut outputs = arrangements(kOutput as i32);

    if let Some(main) = inputs.first_mut() {
        *main = kStereo;
    }

    if let Some(main) = outputs.first_mut() {
        *main = kStereo;
    }

    unsafe {
        // Plugins are allowed to refuse our arrangement. If they do, we just
        // use the one they already have.
        processor.setBusArrangements(
            inputs.as_mut_ptr(),
            inputs.len() as i32,
            outputs.as_mut_ptr(),
            outputs.len() as i32,
        );

        if !inputs.is_empty() {
            component.activateBus(kAudio as i32, kInput as i32, 0, 1);
        }

        if !outputs.is_empty() {
            component.activateBus(kAudio as i32, kOutput as i32, 0, 1);
        }
    }

    let accepts_events = unsafe { component.getBusCount(kEvent as i32, kInput as i32) } > 0;
    if accepts_events {
        unsafe { component.activateBus(kEvent as i32, kInput as i32, 0, 1) };
    }

    let channel_counts = |arrangements: Vec<SpeakerArrangement>| -> Vec<usize> {
        arrangements
            .iter()
            .map(|arrangement| arrangement.count_ones() as usize)
            .collect()
    };

    let input_channels = channel_counts(arrangements(kInput as i32));
    let output_channels = channel_counts(arrangements(kOutput as i32));

    let allocate = |channels: &[usize]| -> Vec<Vec<Vec<f32>>> {
        channels
            .iter()
            .map(|&count| vec![vec![0.0; MAX_BLOCK_SIZE]; count])
            .collect()
    };

    Processing {
        setup: None,
        input_buffers: allocate(&input_channels),
        output_buffers: allocate(&output_channels),
        input_channels,
        accepts_events,
        position: 0,
        last_block: None,
    }
}

/// Collects pointers to the channel buffers of each bus, indexed by `[bus][channel]`.
fn channel_pointers(buffers: &mut [Vec<Vec<f32>>]) -> Vec<Vec<*mut f32>> {
    buffers
        .iter_mut()
        .map(|channels| channels.iter_mut().map(|x| x.as_mut_ptr()).collect())
        .collect()
}

/// Wraps the channel pointers of each bus in `AudioBusBuffers`. The returned
/// structures point into `pointers`, which has to outlive them.
fn bus_buffers(pointers: &mut [Vec<*mut f32>]) -> Vec<AudioBusBuffers> {
    pointers
        .iter_mut()
        .map(|channels| AudioBusBuffers {
            numChannels: channels.len() as i32,
            silenceFlags: 0,
            __field0: AudioBusBuffers__type0 {
                channelBuffers32: channels.as_mut_ptr(),
            },
        })
        .collect()
}

/// Converts note events to their VST3 equivalents. Returns `None` for all other events.
fn note_event(event: &ProcessEvent) -> Option<Event> {
    let (offset, r#type, payload) = match *event {
        ProcessEvent::NoteOn {
            offset,
            pitch,
            velocity,
        } => (
            offset,
            Event_::EventTypes_::kNoteOnEvent,
            Event__type0 {
                noteOn: NoteOnEvent {
                    channel: 0,
                    pitch,
                    tuning: 0.0,
                    velocity,
                    length: 0,
                    noteId: -1,
                },
            },
        ),
        ProcessEvent::NoteOff { offset, pitch } => (
            offset,
            Event_::EventTypes_::kNoteOffEvent,
            Event__type0 {
                noteOff: NoteOffEvent {
                    channel: 0,
                    pitch,
                    velocity: 0.0,
                    noteId: -1,
                    tuning: 0.0,
                },
            },
        ),
        ProcessEvent::Parameter { .. } => return None,
    };

    Some(Event {
        busIndex: 0,
        sampleOffset: offset,
        ppqPosition: 0.0,
        flags: 0,
        r#type: r#type as u16,
        __field0: payload,
    })
}

/// Describes the playback position to the plugin, `position` samples since the
/// start of processing.
fn process_context(sample_rate: f64, position: i64, playing: bool) -> ProcessContext {
    let quarter_notes = position as f64 / sample_rate * TEMPO_BPM / 60.0;

    let mut context: ProcessContext = unsafe { std::mem::zeroed() };
    context.state =
        (kTempoValid | kTimeSigValid | kProjectTimeMusicValid | kBarPositionValid | kContTimeValid)
            as u32;

    if playing {
        context.state |= kPlaying as u32;
    }

    context.sampleRate = sample_rate;
    context.projectTimeSamples = position;
    context.continousTimeSamples = position;
    context.projectTimeMusic = quarter_notes;
    context.barPositionMusic = (quarter_notes / 4.0).floor() * 4.0;
    context.tempo = TEMPO_BPM;
    context.timeSigNumerator = 4;
    context.timeSigDenominator = 4;
    context
}

/// Combines the states of the component and the controller of a plugin into a
/// single blob: the length of the component state as a little-endian `u32`,
/// followed by the component state and the controller state.
fn encode_state(component: &[u8], controller: &[u8]) -> Vec<u8> {
    let mut state = Vec::with_capacity(4 + component.len() + controller.len());
    state.extend_from_slice(&(component.len() as u32).to_le_bytes());
    state.extend_from_slice(component);
    state.extend_from_slice(controller);
    state
}

/// The inverse of `encode_state`.
fn decode_state(state: &[u8]) -> Option<(&[u8], &[u8])> {
    let (length, rest) = state.split_first_chunk::<4>()?;
    let length = u32::from_le_bytes(*length) as usize;

    if rest.len() < length {
        return None;
    }

    Some(rest.split_at(length))
}
