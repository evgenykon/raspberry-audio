// audio-server: small HTTP + WebSocket bridge between the browser UI and the
// FluidSynth TCP shell (default 127.0.0.1:9800).
//
// Env: FLUID_ADDR (127.0.0.1:9800), BIND_ADDR (0.0.0.0:3000)

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::broadcast;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const IDLE_TIMEOUT: Duration = Duration::from_millis(120);

#[derive(Clone, Debug, Serialize, Default)]
struct FontInfo {
    id: u32,
    path: String,
}

#[derive(Clone, Debug, Serialize, Default)]
struct Preset {
    font: u32,
    bank: u16,
    prog: u16,
    name: String,
}

#[derive(Clone, Debug, Serialize, Default)]
struct Channel {
    chan: u8,
    preset: String,
}

#[derive(Clone, Debug, Serialize, Default)]
struct Settings {
    reverb: bool,
    chorus: bool,
}

#[derive(Clone, Debug, Serialize, Default)]
struct SynthState {
    gain: f32,
    settings: Settings,
    fonts: Vec<FontInfo>,
    presets: Vec<Preset>,
    channels: Vec<Channel>,
}

struct App {
    fluid_addr: String,
    tx: broadcast::Sender<String>,
}

/// Send one command to the FluidSynth shell and read the response until the
/// stream goes quiet. A fresh TCP connection per command: Fluidsynth has no
/// prompt or framing, and the shell is local only.
async fn fluid_cmd(addr: &str, cmd: &str) -> Result<String, String> {
    let mut stream = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(addr))
        .await
        .map_err(|_| format!("fluidsynth shell at {addr}: connect timeout"))?
        .map_err(|e| format!("fluidsynth shell at {addr}: {e}"))?;

    stream
        .write_all(format!("{cmd}\n").as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    stream.flush().await.ok();

    let mut out: Vec<u8> = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match tokio::time::timeout(IDLE_TIMEOUT, stream.read(&mut buf)).await {
            Ok(Ok(0)) => break,
            Ok(Ok(n)) => out.extend_from_slice(&buf[..n]),
            Ok(Err(e)) => return Err(e.to_string()),
            Err(_) => break,
        }
    }
    Ok(String::from_utf8_lossy(&out).into_owned())
}

fn parse_preset_line(font: u32, line: &str) -> Option<Preset> {
    // "000-040 Violin"
    let line = line.trim();
    let (code, name) = line.split_once(' ')?;
    let (bank, prog) = code.split_once('-')?;
    Some(Preset {
        font,
        bank: bank.parse().ok()?,
        prog: prog.parse().ok()?,
        name: name.trim().to_string(),
    })
}

async fn read_state(addr: &str) -> Result<SynthState, String> {
    let mut st = SynthState::default();

    let gain = fluid_cmd(addr, "get synth.gain").await?;
    st.gain = gain.trim().parse().unwrap_or(0.0);

    st.settings.reverb = fluid_cmd(addr, "get synth.reverb.active")
        .await?
        .trim()
        == "1";
    st.settings.chorus = fluid_cmd(addr, "get synth.chorus.active")
        .await?
        .trim()
        == "1";

    let fonts_out = fluid_cmd(addr, "fonts").await?;
    for line in fonts_out.lines().skip(1) {
        let mut it = line.trim().split_whitespace();
        if let (Some(id), Some(path)) = (it.next(), it.next()) {
            if let Ok(id) = id.parse::<u32>() {
                st.fonts.push(FontInfo {
                    id,
                    path: path.to_string(),
                });
            }
        }
    }

    for f in &st.fonts {
        let out = fluid_cmd(addr, &format!("inst {}", f.id)).await?;
        for line in out.lines() {
            if let Some(p) = parse_preset_line(f.id, line) {
                st.presets.push(p);
            }
        }
    }

    let ch_out = fluid_cmd(addr, "channels").await?;
    for line in ch_out.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("chan ") {
            if let Some((num, name)) = rest.split_once(',') {
                if let Ok(chan) = num.trim().parse::<u8>() {
                    st.channels.push(Channel {
                        chan,
                        preset: name.trim().to_string(),
                    });
                }
            }
        }
    }

    Ok(st)
}

fn state_message(st: &SynthState) -> String {
    json!({ "type": "state", "state": st }).to_string()
}

async fn broadcast_state(app: &Arc<App>) {
    match read_state(&app.fluid_addr).await {
        Ok(st) => {
            let _ = app.tx.send(state_message(&st));
        }
        Err(err) => {
            let _ = app
                .tx
                .send(json!({ "type": "error", "message": err }).to_string());
        }
    }
}

async fn apply_client_command(app: &Arc<App>, text: &str) -> Result<(), String> {
    let msg: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    let kind = msg.get("type").and_then(|v| v.as_str()).unwrap_or("");

    match kind {
        "select" => {
            let chan = msg.get("chan").and_then(|v| v.as_u64()).unwrap_or(0);
            let font = msg.get("font").and_then(|v| v.as_u64()).unwrap_or(1);
            let bank = msg.get("bank").and_then(|v| v.as_u64()).unwrap_or(0);
            let prog = msg.get("prog").and_then(|v| v.as_u64()).unwrap_or(0);
            fluid_cmd(
                &app.fluid_addr,
                &format!("select {chan} {font} {bank} {prog}"),
            )
            .await?;
        }
        "gain" => {
            let value = msg.get("value").and_then(|v| v.as_f64()).unwrap_or(0.5);
            let value = value.clamp(0.0, 2.0);
            // shell "gain" is a no-op on 2.4.x; the real-time setting works
            fluid_cmd(&app.fluid_addr, &format!("set synth.gain {value:.3}")).await?;
        }
        "note" => {
            let chan = msg.get("chan").and_then(|v| v.as_u64()).unwrap_or(0);
            let key = msg.get("key").and_then(|v| v.as_u64()).unwrap_or(60);
            let vel = msg.get("vel").and_then(|v| v.as_u64()).unwrap_or(100);
            if msg.get("on").and_then(|v| v.as_bool()).unwrap_or(true) {
                fluid_cmd(&app.fluid_addr, &format!("noteon {chan} {key} {vel}")).await?;
            } else {
                fluid_cmd(&app.fluid_addr, &format!("noteoff {chan} {key}")).await?;
            }
        }
        "reset" => {
            fluid_cmd(&app.fluid_addr, "reset").await?;
        }
        "set" => {
            let name = msg
                .get("name")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "set: missing name".to_string())?;
            // only realtime synth.* settings are exposed to the UI
            if !name.starts_with("synth.") || name.contains(' ') {
                return Err(format!("setting not allowed: {name}"));
            }
            let value = match msg.get("value") {
                Some(Value::String(s)) => s.clone(),
                Some(other) => other.to_string(),
                None => return Err("set: missing value".to_string()),
            };
            if value.contains(' ') || value.len() > 32 {
                return Err("set: bad value".to_string());
            }
            fluid_cmd(&app.fluid_addr, &format!("set {name} {value}")).await?;
        }
        "load" => {
            let path = msg
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "load: missing path".to_string())?;
            if path.contains(' ') || !(path.ends_with(".sf2") || path.ends_with(".sf3")) {
                return Err("load: path must be a .sf2/.sf3 file without spaces".to_string());
            }
            let out = fluid_cmd(&app.fluid_addr, &format!("load {path}")).await?;
            if out.to_lowercase().contains("error") || out.to_lowercase().contains("failed") {
                return Err(format!("load failed: {}", out.trim()));
            }
        }
        "unload" => {
            let id = msg
                .get("id")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| "unload: missing id".to_string())?;
            fluid_cmd(&app.fluid_addr, &format!("unload {id}")).await?;
        }
        "refresh" => {}
        other => return Err(format!("unknown command: {other}")),
    }
    Ok(())
}

async fn ws_handler(ws: WebSocketUpgrade, State(app): State<Arc<App>>) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws(socket, app))
}

async fn handle_ws(socket: WebSocket, app: Arc<App>) {
    let (mut sink, mut stream) = socket.split();
    let mut rx = app.tx.subscribe();

    match read_state(&app.fluid_addr).await {
        Ok(st) => {
            if sink
                .send(Message::Text(state_message(&st).into()))
                .await
                .is_err()
            {
                return;
            }
        }
        Err(err) => {
            let _ = sink
                .send(Message::Text(
                    json!({ "type": "error", "message": err }).to_string().into(),
                ))
                .await;
        }
    }

    loop {
        tokio::select! {
            incoming = stream.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        if let Err(err) = apply_client_command(&app, text.as_str()).await {
                            let _ = sink
                                .send(Message::Text(json!({ "type": "error", "message": err }).to_string().into()))
                                .await;
                        }
                        broadcast_state(&app).await;
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                }
            }
            out = rx.recv() => {
                match out {
                    Ok(payload) => {
                        if sink.send(Message::Text(payload.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }
}

async fn api_state(State(app): State<Arc<App>>) -> impl IntoResponse {
    match read_state(&app.fluid_addr).await {
        Ok(st) => Json(json!({ "state": st })),
        Err(err) => Json(json!({ "error": err })),
    }
}

async fn healthz() -> &'static str {
    "ok"
}

#[tokio::main]
async fn main() {
    let fluid_addr =
        std::env::var("FLUID_ADDR").unwrap_or_else(|_| "127.0.0.1:9800".to_string());
    let bind_addr =
        std::env::var("BIND_ADDR").unwrap_or_else(|_| "0.0.0.0:3000".to_string());

    let (tx, _) = broadcast::channel::<String>(64);
    let app = Arc::new(App { fluid_addr, tx });

    let router = Router::new()
        .route("/ws", get(ws_handler))
        .route("/api/state", get(api_state))
        .route("/healthz", get(healthz))
        .with_state(app);

    let addr: SocketAddr = bind_addr.parse().expect("invalid BIND_ADDR");
    println!("audio-server listening on http://{addr} (fluidsynth shell)");
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("bind failed");
    axum::serve(listener, router).await.expect("server failed");
}
