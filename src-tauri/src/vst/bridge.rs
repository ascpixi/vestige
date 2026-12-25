//! Provides the audio bridge, a WebSocket server that streams audio between the
//! webview and plugins. Each plugin instance gets its own connection.

// We stream audio over WebSockets, as Tauri commands are too slow and too irregular
// to carry it in real-time. The server only listens on the loopback interface, and
// only accepts connections that know the random token handed out to the webview.
//
// The connection URL looks like `ws://127.0.0.1:<port>/?token=<token>&instance=<id>&sampleRate=<Hz>&offline=<0 or 1>`.
//
// Each binary message sent by the webview is a block to process, made out of
// little-endian values:
//
// - `u32`: the number of frames in the block,
// - `u32`: the number of events,
// - the events, each one being 16 bytes long:
//     - `u32`: the kind of the event (`0` = note on, `1` = note off, `2` = parameter change),
//     - `i32`: the offset of the event into the block, in frames,
//     - `u32`: the MIDI pitch of the note, or the ID of the parameter,
//     - `f32`: the velocity of the note (in the range of [0.0; 1.0]), or the normalized
//       value of the parameter,
// - `f32 * frames`: the left channel of the input,
// - `f32 * frames`: the right channel of the input.
//
// We respond to each block with the processed audio, as `f32 * frames` for the left
// channel, followed by `f32 * frames` for the right channel.

use std::net::{TcpListener, TcpStream};
use std::sync::Arc;

use tauri::AppHandle;
use tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tungstenite::http::StatusCode;
use tungstenite::Message;

use super::instance::{PluginInstance, ProcessEvent, MAX_BLOCK_SIZE};
use super::{run_on_main_thread, Instances};

/// The size of a single event in a block message, in bytes.
const EVENT_SIZE: usize = 16;

const EVENT_NOTE_ON: u32 = 0;
const EVENT_NOTE_OFF: u32 = 1;
const EVENT_PARAMETER: u32 = 2;

/// Represents what the webview needs to know to connect to the audio bridge.
#[derive(Clone, Debug, serde::Serialize)]
pub struct Bridge {
    pub port: u16,
    pub token: String,
}

struct StreamRequest {
    token: String,
    instance: u32,
    sample_rate: f64,
    offline: bool,
}

/// Starts the audio bridge on a random port.
pub fn start(app: AppHandle, instances: Instances) -> Result<Bridge, String> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|err| format!("Could not start the audio bridge: {err}"))?;

    let port = listener
        .local_addr()
        .map_err(|err| format!("Could not start the audio bridge: {err}"))?
        .port();

    let bridge = Bridge {
        port,
        token: random_token()?,
    };

    let token = bridge.token.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let app = app.clone();
            let instances = instances.clone();
            let token = token.clone();

            std::thread::spawn(move || {
                if let Err(err) = serve(stream, &token, &app, &instances) {
                    log::warn!("An audio stream was closed: {err}");
                }
            });
        }
    });

    Ok(bridge)
}

fn random_token() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|err| format!("Could not generate a token: {err}"))?;

    Ok(bytes.iter().map(|x| format!("{x:02x}")).collect())
}

fn serve(
    stream: TcpStream,
    token: &str,
    app: &AppHandle,
    instances: &Instances,
) -> Result<(), String> {
    // Blocks are small and latency-sensitive, so we don't want them to be delayed
    // by Nagle's algorithm.
    stream.set_nodelay(true).map_err(|err| err.to_string())?;

    let mut stream_request = None;
    let mut socket =
        tungstenite::accept_hdr(
            stream,
            |request: &Request, response: Response| match parse_request(request) {
                Some(parsed) if parsed.token == token => {
                    stream_request = Some(parsed);
                    Ok(response)
                }
                _ => Err(rejection()),
            },
        )
        .map_err(|err| err.to_string())?;

    let stream_request = stream_request.ok_or("The stream request was invalid.")?;

    let instance = instances
        .lock()
        .unwrap()
        .get(&stream_request.instance)
        .cloned()
        .ok_or_else(|| {
            format!(
                "There is no plugin instance with ID {}.",
                stream_request.instance
            )
        })?;

    prepare(
        app,
        &instance,
        stream_request.sample_rate,
        stream_request.offline,
    )?;

    let mut output = vec![0.0f32; MAX_BLOCK_SIZE * 2];

    loop {
        let message = socket.read().map_err(|err| err.to_string())?;

        let block = match message {
            Message::Binary(block) => block,
            Message::Close(_) => return Ok(()),
            _ => continue,
        };

        let (frames, events, input) = parse_block(&block)?;
        let output = &mut output[..frames * 2];

        instance.process(frames, &input, &events, output);

        let response: Vec<u8> = output.iter().flat_map(|x| x.to_le_bytes()).collect();
        socket
            .send(Message::Binary(response.into()))
            .map_err(|err| err.to_string())?;
    }
}

fn rejection() -> ErrorResponse {
    let mut response = ErrorResponse::new(None);
    *response.status_mut() = StatusCode::FORBIDDEN;
    response
}

fn parse_request(request: &Request) -> Option<StreamRequest> {
    let query = request.uri().query()?;

    let mut token = None;
    let mut instance = None;
    let mut sample_rate = None;
    let mut offline = None;

    for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
        match key.as_ref() {
            "token" => token = Some(value.into_owned()),
            "instance" => instance = value.parse().ok(),
            "sampleRate" => sample_rate = value.parse().ok(),
            "offline" => offline = Some(value == "1"),
            _ => {}
        }
    }

    Some(StreamRequest {
        token: token?,
        instance: instance?,
        sample_rate: sample_rate?,
        offline: offline?,
    })
}

fn prepare(
    app: &AppHandle,
    instance: &Arc<PluginInstance>,
    sample_rate: f64,
    offline: bool,
) -> Result<(), String> {
    // Plugins have to be set up on the main thread.
    let instance = instance.clone();
    run_on_main_thread(app, move || instance.prepare(sample_rate, offline))?
}

/// Parses a block message, returning the number of frames, the events, and the
/// input audio (the left channel, followed by the right one).
fn parse_block(block: &[u8]) -> Result<(usize, Vec<ProcessEvent>, Vec<f32>), String> {
    let malformed = || "The webview sent a malformed block of audio.".to_owned();

    let read_u32 = |offset: usize| -> Option<u32> {
        let bytes = block.get(offset..offset + 4)?;
        Some(u32::from_le_bytes(bytes.try_into().ok()?))
    };

    let frames = read_u32(0).ok_or_else(malformed)? as usize;
    let event_count = read_u32(4).ok_or_else(malformed)? as usize;

    if frames > MAX_BLOCK_SIZE {
        return Err(format!(
            "Blocks can be at most {MAX_BLOCK_SIZE} frames long, but got {frames} frames."
        ));
    }

    let audio_start = 8 + event_count * EVENT_SIZE;
    if block.len() != audio_start + frames * 2 * 4 {
        return Err(malformed());
    }

    let mut events = Vec::with_capacity(event_count);
    for index in 0..event_count {
        let start = 8 + index * EVENT_SIZE;

        let kind = read_u32(start).ok_or_else(malformed)?;
        let offset = read_u32(start + 4).ok_or_else(malformed)? as i32;
        let id = read_u32(start + 8).ok_or_else(malformed)?;
        let value = f32::from_bits(read_u32(start + 12).ok_or_else(malformed)?);

        let event = match kind {
            EVENT_NOTE_ON => ProcessEvent::NoteOn {
                offset,
                pitch: id as i16,
                velocity: value,
            },
            EVENT_NOTE_OFF => ProcessEvent::NoteOff {
                offset,
                pitch: id as i16,
            },
            EVENT_PARAMETER => ProcessEvent::Parameter {
                offset,
                id,
                value: value as f64,
            },
            _ => return Err(malformed()),
        };

        events.push(event);
    }

    let input = block[audio_start..]
        .chunks_exact(4)
        .map(|x| f32::from_le_bytes([x[0], x[1], x[2], x[3]]))
        .collect();

    Ok((frames, events, input))
}
