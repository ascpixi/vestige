//! Implementations of the COM interfaces that a VST3 host has to provide to plugins.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::ffi::{c_char, c_void, CString};
use std::sync::Mutex;

use vst3::Steinberg::IBStream_::IStreamSeekMode_::{kIBSeekCur, kIBSeekEnd, kIBSeekSet};
use vst3::Steinberg::Vst::IAttributeList_::AttrID;
use vst3::Steinberg::Vst::{
    Event, IAttributeList, IAttributeListTrait, IEventList, IEventListTrait, IHostApplication,
    IHostApplicationTrait, IMessage, IMessageTrait, IParamValueQueue, IParamValueQueueTrait,
    IParameterChanges, IParameterChangesTrait, ParamID, ParamValue, String128, TChar,
};
use vst3::Steinberg::{
    int32, int64, kInvalidArgument, kNoInterface, kResultFalse, kResultOk, tresult, uint32,
    IBStream, IBStreamTrait, TUID,
};
use vst3::{Class, ComWrapper, Interface};

use super::module::{c_str, string_to_utf16};

/// The name that Vestige reports to plugins.
const HOST_NAME: &str = "Vestige";

/// Compares a class or interface ID passed in by a plugin with the ID of `I`.
unsafe fn is_iid<I: Interface>(id: *const TUID) -> bool {
    !id.is_null() && (*id).map(|x| x as u8) == I::IID
}

/// The host context passed to plugins when they're initialized. Besides telling
/// plugins our name, it lets them create messages to communicate between their
/// processor and controller.
pub struct HostApplication;

impl Class for HostApplication {
    type Interfaces = (IHostApplication,);
}

impl IHostApplicationTrait for HostApplication {
    unsafe fn getName(&self, name: *mut String128) -> tresult {
        if name.is_null() {
            return kInvalidArgument;
        }

        string_to_utf16(HOST_NAME, &mut *name);
        kResultOk
    }

    unsafe fn createInstance(
        &self,
        cid: *mut TUID,
        iid: *mut TUID,
        obj: *mut *mut c_void,
    ) -> tresult {
        if obj.is_null() {
            return kInvalidArgument;
        }

        if is_iid::<IMessage>(cid) && is_iid::<IMessage>(iid) {
            let message = ComWrapper::new(HostMessage::default());
            *obj = message.to_com_ptr::<IMessage>().unwrap().into_raw() as *mut c_void;
            return kResultOk;
        }

        if is_iid::<IAttributeList>(cid) && is_iid::<IAttributeList>(iid) {
            let list = ComWrapper::new(AttributeList::default());
            *obj = list.to_com_ptr::<IAttributeList>().unwrap().into_raw() as *mut c_void;
            return kResultOk;
        }

        *obj = std::ptr::null_mut();
        kNoInterface
    }
}

/// A message that plugins send between their processor and controller.
pub struct HostMessage {
    id: Mutex<Option<CString>>,
    attributes: ComWrapper<AttributeList>,
}

impl Default for HostMessage {
    fn default() -> Self {
        HostMessage {
            id: Mutex::new(None),
            attributes: ComWrapper::new(AttributeList::default()),
        }
    }
}

impl Class for HostMessage {
    type Interfaces = (IMessage,);
}

impl IMessageTrait for HostMessage {
    unsafe fn getMessageID(&self) -> *const c_char {
        match &*self.id.lock().unwrap() {
            Some(id) => id.as_ptr(),
            None => std::ptr::null(),
        }
    }

    unsafe fn setMessageID(&self, id: *const c_char) {
        *self.id.lock().unwrap() = c_str(id).and_then(|x| CString::new(x).ok());
    }

    unsafe fn getAttributes(&self) -> *mut IAttributeList {
        // Just like in the VST3 SDK, the returned pointer is borrowed - its reference
        // count is not incremented.
        self.attributes
            .as_com_ref::<IAttributeList>()
            .unwrap()
            .as_ptr()
    }
}

enum Attribute {
    Int(i64),
    Float(f64),
    String(Vec<TChar>),
    Binary(Vec<u8>),
}

/// A key-value store attached to a `HostMessage`.
#[derive(Default)]
pub struct AttributeList {
    attributes: Mutex<HashMap<String, Attribute>>,
}

impl AttributeList {
    fn set(&self, id: AttrID, value: Attribute) -> tresult {
        let Some(id) = (unsafe { c_str(id) }) else {
            return kInvalidArgument;
        };

        self.attributes.lock().unwrap().insert(id.to_owned(), value);
        kResultOk
    }
}

impl Class for AttributeList {
    type Interfaces = (IAttributeList,);
}

impl IAttributeListTrait for AttributeList {
    unsafe fn setInt(&self, id: AttrID, value: int64) -> tresult {
        self.set(id, Attribute::Int(value))
    }

    unsafe fn getInt(&self, id: AttrID, value: *mut int64) -> tresult {
        let Some(id) = c_str(id) else {
            return kInvalidArgument;
        };

        match self.attributes.lock().unwrap().get(id) {
            Some(Attribute::Int(stored)) if !value.is_null() => {
                *value = *stored;
                kResultOk
            }
            _ => kResultFalse,
        }
    }

    unsafe fn setFloat(&self, id: AttrID, value: f64) -> tresult {
        self.set(id, Attribute::Float(value))
    }

    unsafe fn getFloat(&self, id: AttrID, value: *mut f64) -> tresult {
        let Some(id) = c_str(id) else {
            return kInvalidArgument;
        };

        match self.attributes.lock().unwrap().get(id) {
            Some(Attribute::Float(stored)) if !value.is_null() => {
                *value = *stored;
                kResultOk
            }
            _ => kResultFalse,
        }
    }

    unsafe fn setString(&self, id: AttrID, string: *const TChar) -> tresult {
        if string.is_null() {
            return kInvalidArgument;
        }

        let mut length = 0;
        while *string.add(length) != 0 {
            length += 1;
        }

        // We store the terminator as well, so that `getString` can copy it over.
        let text = std::slice::from_raw_parts(string, length + 1).to_vec();
        self.set(id, Attribute::String(text))
    }

    unsafe fn getString(&self, id: AttrID, string: *mut TChar, size_in_bytes: uint32) -> tresult {
        let Some(id) = c_str(id) else {
            return kInvalidArgument;
        };

        let attributes = self.attributes.lock().unwrap();
        let Some(Attribute::String(stored)) = attributes.get(id) else {
            return kResultFalse;
        };

        let capacity = size_in_bytes as usize / std::mem::size_of::<TChar>();
        if string.is_null() || capacity == 0 {
            return kInvalidArgument;
        }

        let count = stored.len().min(capacity);
        std::ptr::copy_nonoverlapping(stored.as_ptr(), string, count);
        *string.add(count - 1) = 0;

        kResultOk
    }

    unsafe fn setBinary(&self, id: AttrID, data: *const c_void, size_in_bytes: uint32) -> tresult {
        if data.is_null() && size_in_bytes != 0 {
            return kInvalidArgument;
        }

        let bytes = if size_in_bytes == 0 {
            Vec::new()
        } else {
            std::slice::from_raw_parts(data as *const u8, size_in_bytes as usize).to_vec()
        };

        self.set(id, Attribute::Binary(bytes))
    }

    unsafe fn getBinary(
        &self,
        id: AttrID,
        data: *mut *const c_void,
        size_in_bytes: *mut uint32,
    ) -> tresult {
        let Some(id) = c_str(id) else {
            return kInvalidArgument;
        };

        if data.is_null() || size_in_bytes.is_null() {
            return kInvalidArgument;
        }

        match self.attributes.lock().unwrap().get(id) {
            Some(Attribute::Binary(stored)) => {
                // The buffer is owned by the attribute list, and stays valid for
                // as long as the attribute isn't overwritten.
                *data = stored.as_ptr() as *const c_void;
                *size_in_bytes = stored.len() as uint32;
                kResultOk
            }
            _ => kResultFalse,
        }
    }
}

/// An in-memory stream, used to save and restore the state of plugins.
#[derive(Default)]
pub struct MemoryStream {
    data: RefCell<Vec<u8>>,
    position: Cell<usize>,
}

impl MemoryStream {
    /// Creates a stream which reads from `data`, starting at its beginning.
    pub fn from_bytes(data: Vec<u8>) -> MemoryStream {
        MemoryStream {
            data: RefCell::new(data),
            position: Cell::new(0),
        }
    }

    pub fn rewind(&self) {
        self.position.set(0);
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        self.data.borrow().clone()
    }
}

impl Class for MemoryStream {
    type Interfaces = (IBStream,);
}

impl IBStreamTrait for MemoryStream {
    unsafe fn read(
        &self,
        buffer: *mut c_void,
        num_bytes: int32,
        num_bytes_read: *mut int32,
    ) -> tresult {
        if buffer.is_null() || num_bytes < 0 {
            return kInvalidArgument;
        }

        let data = self.data.borrow();
        let position = self.position.get().min(data.len());
        let count = (num_bytes as usize).min(data.len() - position);

        std::ptr::copy_nonoverlapping(data.as_ptr().add(position), buffer as *mut u8, count);
        self.position.set(position + count);

        if !num_bytes_read.is_null() {
            *num_bytes_read = count as int32;
        }

        kResultOk
    }

    unsafe fn write(
        &self,
        buffer: *mut c_void,
        num_bytes: int32,
        num_bytes_written: *mut int32,
    ) -> tresult {
        if buffer.is_null() || num_bytes < 0 {
            return kInvalidArgument;
        }

        let mut data = self.data.borrow_mut();
        let position = self.position.get();
        let end = position + num_bytes as usize;

        if data.len() < end {
            data.resize(end, 0);
        }

        std::ptr::copy_nonoverlapping(
            buffer as *const u8,
            data.as_mut_ptr().add(position),
            num_bytes as usize,
        );
        self.position.set(end);

        if !num_bytes_written.is_null() {
            *num_bytes_written = num_bytes;
        }

        kResultOk
    }

    unsafe fn seek(&self, pos: int64, mode: int32, result: *mut int64) -> tresult {
        let length = self.data.borrow().len() as i64;

        let base = match mode as u32 {
            x if x == kIBSeekSet as u32 => 0,
            x if x == kIBSeekCur as u32 => self.position.get() as i64,
            x if x == kIBSeekEnd as u32 => length,
            _ => return kInvalidArgument,
        };

        let target = base + pos;
        if target < 0 {
            return kResultFalse;
        }

        self.position.set(target as usize);

        if !result.is_null() {
            *result = target;
        }

        kResultOk
    }

    unsafe fn tell(&self, pos: *mut int64) -> tresult {
        if pos.is_null() {
            return kInvalidArgument;
        }

        *pos = self.position.get() as int64;
        kResultOk
    }
}

/// A list of events (like notes) passed to or received from a plugin while processing.
#[derive(Default)]
pub struct EventList {
    events: RefCell<Vec<Event>>,
}

impl EventList {
    pub fn new(events: Vec<Event>) -> EventList {
        EventList {
            events: RefCell::new(events),
        }
    }
}

impl Class for EventList {
    type Interfaces = (IEventList,);
}

impl IEventListTrait for EventList {
    unsafe fn getEventCount(&self) -> int32 {
        self.events.borrow().len() as int32
    }

    unsafe fn getEvent(&self, index: int32, event: *mut Event) -> tresult {
        if event.is_null() {
            return kInvalidArgument;
        }

        match self.events.borrow().get(index as usize) {
            Some(stored) => {
                *event = *stored;
                kResultOk
            }
            None => kInvalidArgument,
        }
    }

    unsafe fn addEvent(&self, event: *mut Event) -> tresult {
        if event.is_null() {
            return kInvalidArgument;
        }

        self.events.borrow_mut().push(*event);
        kResultOk
    }
}

/// The changes of a single parameter over the course of one processing block.
pub struct ParamValueQueue {
    id: ParamID,
    points: RefCell<Vec<(int32, ParamValue)>>,
}

impl Class for ParamValueQueue {
    type Interfaces = (IParamValueQueue,);
}

impl IParamValueQueueTrait for ParamValueQueue {
    unsafe fn getParameterId(&self) -> ParamID {
        self.id
    }

    unsafe fn getPointCount(&self) -> int32 {
        self.points.borrow().len() as int32
    }

    unsafe fn getPoint(
        &self,
        index: int32,
        sample_offset: *mut int32,
        value: *mut ParamValue,
    ) -> tresult {
        if sample_offset.is_null() || value.is_null() {
            return kInvalidArgument;
        }

        match self.points.borrow().get(index as usize) {
            Some(&(offset, stored)) => {
                *sample_offset = offset;
                *value = stored;
                kResultOk
            }
            None => kInvalidArgument,
        }
    }

    unsafe fn addPoint(
        &self,
        sample_offset: int32,
        value: ParamValue,
        index: *mut int32,
    ) -> tresult {
        let mut points = self.points.borrow_mut();

        // Points have to be sorted by their offset. If there already is a point at
        // this offset, we replace it.
        let position = points.partition_point(|&(offset, _)| offset < sample_offset);
        if points
            .get(position)
            .is_some_and(|&(offset, _)| offset == sample_offset)
        {
            points[position].1 = value;
        } else {
            points.insert(position, (sample_offset, value));
        }

        if !index.is_null() {
            *index = position as int32;
        }

        kResultOk
    }
}

/// All parameter changes passed to or received from a plugin over the course of
/// one processing block.
#[derive(Default)]
pub struct ParameterChanges {
    queues: RefCell<Vec<ComWrapper<ParamValueQueue>>>,
}

impl ParameterChanges {
    /// Records a change of the parameter `id` to `value`, which happens `offset`
    /// samples into the processing block.
    pub fn add(&self, id: ParamID, offset: i32, value: ParamValue) {
        let mut index = 0;
        unsafe { self.addParameterData(&id, &mut index) };

        let queues = self.queues.borrow();
        unsafe { queues[index as usize].addPoint(offset, value, std::ptr::null_mut()) };
    }
}

impl Class for ParameterChanges {
    type Interfaces = (IParameterChanges,);
}

impl IParameterChangesTrait for ParameterChanges {
    unsafe fn getParameterCount(&self) -> int32 {
        self.queues.borrow().len() as int32
    }

    unsafe fn getParameterData(&self, index: int32) -> *mut IParamValueQueue {
        // Just like in the VST3 SDK, the returned pointer is borrowed.
        match self.queues.borrow().get(index as usize) {
            Some(queue) => queue.as_com_ref::<IParamValueQueue>().unwrap().as_ptr(),
            None => std::ptr::null_mut(),
        }
    }

    unsafe fn addParameterData(
        &self,
        id: *const ParamID,
        index: *mut int32,
    ) -> *mut IParamValueQueue {
        if id.is_null() {
            return std::ptr::null_mut();
        }

        let mut queues = self.queues.borrow_mut();

        let position = match queues.iter().position(|queue| queue.id == *id) {
            Some(position) => position,
            None => {
                queues.push(ComWrapper::new(ParamValueQueue {
                    id: *id,
                    points: RefCell::new(Vec::new()),
                }));

                queues.len() - 1
            }
        };

        if !index.is_null() {
            *index = position as int32;
        }

        queues[position]
            .as_com_ref::<IParamValueQueue>()
            .unwrap()
            .as_ptr()
    }
}
