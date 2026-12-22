// audio-server: small HTTP + WebSocket bridge between the browser UI and the
// FluidSynth TCP shell (default 127.0.0.1:9800).
//
// Env: FLUID_ADDR (127.0.0.1:9800), BIND_ADDR (0.0.0.0:3000)

use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::Command;
use tokio::sync::broadcast;

mod fx;
use fx::{default_fx, is_dsp_effect, param_spec, Dsp, FxBank, Snap};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const IDLE_TIMEOUT: Duration = Duration::from_millis(45);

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
struct Reverb {
    active: bool,
    room_size: f32,
    damp: f32,
    width: f32,
    level: f32,
}

#[derive(Clone, Debug, Serialize, Default)]
struct Chorus {
    active: bool,
    voices: i32,
    speed: f32,
    depth: f32,
    level: f32,
}

#[derive(Clone, Debug, Serialize, Default)]
struct Delay {
    active: bool,
    time_ms: f32,
    feedback: f32,
    mix: f32,
}

/// Echo is not a FluidSynth effect: the audio bridge implements it in-line.
/// Params live in atomics so the bridge thread reads them without locking.
#[derive(Debug)]
struct DelayParams {
    active: AtomicBool,
    time_ms: AtomicU32,
    feedback: AtomicU32,
    mix: AtomicU32,
}

impl DelayParams {
    fn new() -> Self {
        Self {
            active: AtomicBool::new(false),
            time_ms: AtomicU32::new(300.0f32.to_bits()),
            feedback: AtomicU32::new(0.35f32.to_bits()),
            mix: AtomicU32::new(0.35f32.to_bits()),
        }
    }
    fn active(&self) -> bool {
        self.active.load(Ordering::Relaxed)
    }
    fn time_ms(&self) -> f32 {
        f32::from_bits(self.time_ms.load(Ordering::Relaxed))
    }
    fn feedback(&self) -> f32 {
        f32::from_bits(self.feedback.load(Ordering::Relaxed))
    }
    fn mix(&self) -> f32 {
        f32::from_bits(self.mix.load(Ordering::Relaxed))
    }
    fn snapshot(&self) -> Delay {
        Delay {
            active: self.active(),
            time_ms: self.time_ms(),
            feedback: self.feedback(),
            mix: self.mix(),
        }
    }
    /// `name` is "delay.<field>"; returns true when recognised.
    fn set(&self, field: &str, value: f32) -> bool {
        match field {
            "active" => {
                self.active.store(value != 0.0, Ordering::Relaxed);
                true
            }
            "time_ms" => {
                self.time_ms
                    .store(value.clamp(1.0, 1200.0).to_bits(), Ordering::Relaxed);
                true
            }
            "feedback" => {
                self.feedback
                    .store(value.clamp(0.0, 0.9).to_bits(), Ordering::Relaxed);
                true
            }
            "mix" => {
                self.mix
                    .store(value.clamp(0.0, 1.0).to_bits(), Ordering::Relaxed);
                true
            }
            _ => false,
        }
    }
}

#[derive(Clone, Debug, Serialize, Default)]
struct Settings {
    reverb: Reverb,
    chorus: Chorus,
    delay: Delay,
    #[serde(flatten)]
    fx: FxBank,
}

#[derive(Clone, Debug, Serialize, Default)]
struct SynthState {
    gain: f32,
    settings: Settings,
    fonts: Vec<FontInfo>,
    presets: Vec<Preset>,
    channels: Vec<Channel>,
    bindings: HashMap<String, String>,
    learning: Option<String>,
    looper: LooperView,
}

#[derive(Clone, Debug, Serialize, Default)]
struct LooperView {
    mode: String,
    length_ms: u32,
    events: usize,
    chan: u8,
    bpm: f32,
    metronome: bool,
    muted: bool,
    tracks: Vec<LoopTrackView>,
}

#[derive(Clone, Debug, Serialize, Default)]
struct LoopTrackView {
    chan: u8,
    muted: bool,
    length_ms: u32,
    events: usize,
    notes: Vec<LoopNote>,
}

#[derive(Clone, Debug, Serialize)]
struct LoopNote {
    start_ms: u32,
    dur_ms: u32,
    key: u8,
}

/// A hardware MIDI button ("cc:64") or key ("note:60") bound to a control.
/// Target ids: "fx:<effect>" (toggle), "param:<setting>" (CC 0..127 -> min..max),
/// "act:preset_next" / "act:preset_prev" (instrument change).
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Binding {
    kind: String,
    num: u8,
    chan: u8,
    #[serde(default)]
    min: f32,
    #[serde(default)]
    max: f32,
}

#[derive(Default)]
struct Bindings {
    map: HashMap<String, Binding>,
    learning: Option<String>,
    learn_min: f32,
    learn_max: f32,
}

fn bindings_path() -> String {
    std::env::var("BINDINGS_FILE").unwrap_or_else(|_| "bindings.json".to_string())
}

fn save_bindings(b: &Bindings) {
    if let Ok(json) = serde_json::to_string(&b.map) {
        let _ = std::fs::write(bindings_path(), json);
    }
}

fn load_bindings() -> HashMap<String, Binding> {
    std::fs::read_to_string(bindings_path())
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn valid_target(t: &str) -> bool {
    if let Some(e) = t.strip_prefix("fx:") {
        return matches!(e, "reverb" | "chorus" | "delay") || is_dsp_effect(e);
    }
    if let Some(a) = t.strip_prefix("loop:") {
        return matches!(
            a,
            "record"
                | "play"
                | "stop"
                | "clear"
                | "metronome"
                | "bpm_up"
                | "bpm_down"
                | "mute"
                | "chan_next"
                | "chan_prev"
        );
    }
    if let Some(p) = t.strip_prefix("param:") {
        if p == "gain" {
            return true;
        }
        if p.starts_with("delay.") {
            return matches!(p, "delay.time_ms" | "delay.feedback" | "delay.mix");
        }
        if p.starts_with("synth.reverb.") || p.starts_with("synth.chorus.") {
            return true;
        }
        if let Some((effect, field)) = p.split_once('.') {
            if is_dsp_effect(effect) {
                return param_spec(effect).iter().any(|(n, _, _, _)| *n == field);
            }
        }
        return false;
    }
    matches!(t, "act:preset_next" | "act:preset_prev")
}

/// Зона клавиатуры: диапазон MIDI-нот, который играет на своём канале (своим инструментом).
/// `shift` — транспонирование в полутонах для этой зоны.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Zone {
    low: u8,
    high: u8,
    chan: u8,
    #[serde(default)]
    shift: i8,
}

/// MIDI-лупер: запоминает ноты/CC с клавиатуры и зацикливает их воспроизведение.
#[derive(Clone, Copy, PartialEq, Debug)]
enum LoopMode {
    Idle,
    Recording,
    Playing,
}

#[derive(Clone, Debug)]
struct LoopEvent {
    t_ms: u32,
    on: bool, // true=noteon/false=noteoff
    key: u8,
    vel: u8,
}

struct LooperState {
    mode: LoopMode,
    /// события по каналам (многодорожечный луп: дорожка = канал)
    events: Vec<Vec<LoopEvent>>,
    muted: [bool; 16],
    length_ms: u32,
    chan: u8,
    rec_start: Option<Instant>,
    /// смещение старта записи от ближайшей точки сетки метронома (мс, может быть отрицательным)
    rec_phase: i32,
    /// позиция t=0 петли в 16-х долях от начала такта (чтобы старт играл фаза-в-фазу)
    grid_phase: u8,
    generation: u64,
    /// темп (BPM) и метроном; при включённом метрономе луп синхронизируется и квантуется
    bpm: f32,
    metronome: bool,
    metro_gen: u64,
}

impl Default for LooperState {
    fn default() -> Self {
        Self {
            mode: LoopMode::Idle,
            events: vec![Vec::new(); 16],
            muted: [false; 16],
            length_ms: 0,
            chan: 0,
            rec_start: None,
            rec_phase: 0,
            grid_phase: 0,
            generation: 0,
            bpm: 120.0,
            metronome: false,
            metro_gen: 0,
        }
    }
}

impl LooperState {
    fn has_events(&self) -> bool {
        self.events.iter().any(|e| !e.is_empty())
    }
    fn total_events(&self) -> usize {
        self.events.iter().map(|e| e.len()).sum()
    }
}

fn quant_step_ms(bpm: f32) -> u32 {
    (60000.0 / bpm.clamp(30.0, 300.0) / 4.0).max(8.0) as u32 // 16-я нота
}

fn quantize_ms(t: u32, step: u32) -> u32 {
    let s = step.max(1) as f32;
    ((t as f32 / s).round() as u32).saturating_mul(step)
}

/// Завершение записи: длину петли при включённом метрономе выравниваем по тактам.
fn finish_loop_length(l: &mut LooperState, raw_ms: u32) {
    let old_len = l.length_ms;
    let new_len = if l.metronome {
        let bar = (60000.0 / l.bpm.clamp(30.0, 300.0) * 4.0).max(1.0) as u32;
        // ровный счёт: длина петли кратна 4 тактам (4, 8, 12, 16 ...)
        let raw_bars = ((raw_ms as f32 / bar as f32).round()).max(1.0) as u32;
        let bars = (((raw_bars + 2) / 4) * 4).max(4);
        bars * bar
    } else {
        raw_ms.max(200)
    };
    // при овердабе существующая петля не должна укорачиваться
    l.length_ms = new_len.max(old_len);
    let len = l.length_ms;
    for ch in l.events.iter_mut() {
        ch.retain(|e| e.t_ms < len);
    }
}

struct App {
    fluid_addr: String,
    tx: broadcast::Sender<String>,
    monitored: StdMutex<HashSet<String>>,
    delay: Arc<DelayParams>,
    bindings: StdMutex<Bindings>,
    /// DSP-эффекты моста (overdrive, amp, cab, wah, eq, ...)
    fx: Arc<StdMutex<FxBank>>,
    /// порядок обработки в мосту (имена эффектов + "delay")
    chain: StdMutex<Vec<String>>,
    /// зоны клавиатуры (пусто = обычная игра на канале 0)
    zones: StdMutex<Vec<Zone>>,
    /// MIDI-лупер
    looper: StdMutex<LooperState>,
    /// последнее принятое значение param-CC: "cc:target" -> value (фильтр дребезга ручек)
    last_param: StdMutex<HashMap<String, u8>>,
    /// метроном-якорь: (момент последней доли, bpm, номер доли) — общая сетка для лупера
    metro_anchor: StdMutex<Option<(Instant, f32, u32)>>,
    /// последние ноты (для захвата ноты, нажатой одновременно с кнопкой «запись»)
    recent_notes: StdMutex<Vec<(Instant, bool, u8, u8)>>,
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

/// Send several commands on one TCP connection and read the combined output
/// until the stream goes quiet (one idle wait instead of one per command).
async fn fluid_multi(addr: &str, cmds: &[String]) -> Result<String, String> {
    let mut stream = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(addr))
        .await
        .map_err(|_| format!("fluidsynth shell at {addr}: connect timeout"))?
        .map_err(|e| format!("fluidsynth shell at {addr}: {e}"))?;

    let mut payload = String::new();
    for c in cmds {
        payload.push_str(c);
        payload.push('\n');
    }
    stream
        .write_all(payload.as_bytes())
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

async fn read_state(addr: &str, delay: &DelayParams) -> Result<SynthState, String> {
    let mut st = SynthState::default();

    // one connection: all numeric settings, the font list and channel presets
    let cmds: Vec<String> = [
        "get synth.gain",
        "get synth.reverb.active",
        "get synth.reverb.room-size",
        "get synth.reverb.damp",
        "get synth.reverb.width",
        "get synth.reverb.level",
        "get synth.chorus.active",
        "get synth.chorus.voices",
        "get synth.chorus.speed",
        "get synth.chorus.depth",
        "get synth.chorus.level",
        "fonts",
        "channels",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let out = fluid_multi(addr, &cmds).await?;
    let lines: Vec<&str> = out.lines().collect();
    let val = |i: usize| -> f32 {
        lines
            .get(i)
            .and_then(|l| l.trim().parse::<f32>().ok())
            .unwrap_or(0.0)
    };
    let flag = |i: usize| -> bool { val(i) != 0.0 };

    st.gain = val(0);
    st.settings.reverb = Reverb {
        active: flag(1),
        room_size: val(2),
        damp: val(3),
        width: val(4),
        level: val(5),
    };
    st.settings.chorus = Chorus {
        active: flag(6) && val(6) > 0.0,
        voices: val(7) as i32,
        speed: val(8),
        depth: val(9),
        level: val(10),
    };
    st.settings.delay = delay.snapshot();

    for line in lines.iter().skip(11) {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("chan ") {
            if let Some((num, name)) = rest.split_once(',') {
                if let Ok(chan) = num.trim().parse::<u8>() {
                    st.channels.push(Channel {
                        chan,
                        preset: name.trim().to_string(),
                    });
                }
            }
            continue;
        }
        let mut it = t.split_whitespace();
        if let (Some(id), Some(path)) = (it.next(), it.next()) {
            if let Ok(id) = id.parse::<u32>() {
                if path.starts_with('/') {
                    st.fonts.push(FontInfo {
                        id,
                        path: path.to_string(),
                    });
                }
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

    Ok(st)
}

fn state_message(st: &SynthState) -> String {
    json!({ "type": "state", "state": st }).to_string()
}

fn apply_bindings(app: &App, st: &mut SynthState) {
    let b = app.bindings.lock().unwrap();
    st.bindings = b
        .map
        .iter()
        .map(|(k, v)| (k.clone(), format!("{}:{}", v.kind, v.num)))
        .collect();
    st.learning = b.learning.clone();
    st.settings.fx = app.fx.lock().unwrap().clone();
    {
        let l = app.looper.lock().unwrap();
        let mut tracks: Vec<LoopTrackView> = Vec::new();
        for ch in 0..16u8 {
            let evs = &l.events[ch as usize];
            if evs.is_empty() {
                continue;
            }
            // сворачиваем пары noteon/noteoff в отрезки для отрисовки дорожки
            let mut notes: Vec<LoopNote> = Vec::new();
            let mut open: HashMap<u8, u32> = HashMap::new();
            for ev in evs {
                if ev.on {
                    open.insert(ev.key, ev.t_ms);
                } else if let Some(st_ms) = open.remove(&ev.key) {
                    notes.push(LoopNote {
                        start_ms: st_ms,
                        dur_ms: ev.t_ms.saturating_sub(st_ms).max(40),
                        key: ev.key,
                    });
                }
            }
            for (key, st_ms) in open {
                notes.push(LoopNote {
                    start_ms: st_ms,
                    dur_ms: l.length_ms.saturating_sub(st_ms).max(40),
                    key,
                });
            }
            tracks.push(LoopTrackView {
                chan: ch,
                muted: l.muted[ch as usize],
                length_ms: l.length_ms,
                events: evs.len(),
                notes,
            });
        }
        st.looper = LooperView {
            mode: match l.mode {
                LoopMode::Idle => "idle",
                LoopMode::Recording => "recording",
                LoopMode::Playing => "playing",
            }
            .to_string(),
            length_ms: l.length_ms,
            events: l.total_events(),
            chan: l.chan,
            bpm: l.bpm,
            metronome: l.metronome,
            muted: l.muted[(l.chan as usize).min(15)],
            tracks,
        };
    }
}

async fn broadcast_state(app: &Arc<App>) {
    match read_state(&app.fluid_addr, &app.delay).await {
        Ok(mut st) => {
            apply_bindings(app, &mut st);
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
            let value = value.clamp(0.0, 5.0);
            // shell "gain" is a no-op on 2.4.x; the real-time setting works
            fluid_cmd(&app.fluid_addr, &format!("set synth.gain {value:.3}")).await?;
        }
        "note" => {
            let chan = msg.get("chan").and_then(|v| v.as_u64()).unwrap_or(0);
            let key = msg.get("key").and_then(|v| v.as_u64()).unwrap_or(60);
            let vel = msg.get("vel").and_then(|v| v.as_u64()).unwrap_or(100);
            // если заданы зоны — клик по клавише в UI тоже идёт через зону
            let zone_map = {
                let z = app.zones.lock().unwrap();
                if z.is_empty() {
                    None
                } else {
                    z.iter()
                        .find(|z| key as u8 >= z.low && key as u8 <= z.high)
                        .map(|z| (z.chan as u64, z.shift))
                }
            };
            let (chan, key) = match zone_map {
                Some((zc, sh)) => {
                    let k = (key as i64 + sh as i64).clamp(0, 127) as u64;
                    (zc, k)
                }
                None => (chan, key),
            };
            if msg.get("on").and_then(|v| v.as_bool()).unwrap_or(true) {
                fluid_cmd(&app.fluid_addr, &format!("noteon {chan} {key} {vel}")).await?;
                let _ = app.tx.send(
                    json!({ "type": "note", "on": true, "key": key, "vel": vel }).to_string(),
                );
            } else {
                fluid_cmd(&app.fluid_addr, &format!("noteoff {chan} {key}")).await?;
                let _ = app.tx.send(
                    json!({ "type": "note", "on": false, "key": key, "vel": 0 }).to_string(),
                );
            }
        }
        "reset" => {
            fluid_cmd(&app.fluid_addr, "reset").await?;
        }
        "cc" => {
            let chan = msg.get("chan").and_then(|v| v.as_u64()).unwrap_or(0);
            let ctrl = msg.get("ctrl").and_then(|v| v.as_u64()).unwrap_or(0);
            let value = msg.get("value").and_then(|v| v.as_u64()).unwrap_or(0);
            fluid_cmd(&app.fluid_addr, &format!("cc {chan} {ctrl} {value}")).await?;
        }
        "cc_all" => {
            // broadcast a controller change to all 16 MIDI channels in one socket round
            let ctrl = msg.get("ctrl").and_then(|v| v.as_u64()).unwrap_or(0);
            let value = msg.get("value").and_then(|v| v.as_u64()).unwrap_or(0);
            let cmds: Vec<String> = (0..16)
                .map(|ch| format!("cc {ch} {ctrl} {value}"))
                .collect();
            fluid_multi(&app.fluid_addr, &cmds).await?;
        }
        "learn" => {
            let target = msg
                .get("target")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "learn: missing target".to_string())?;
            if !valid_target(target) {
                return Err(format!("learn: unknown target {target}"));
            }
            let min = msg.get("min").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
            let max = msg.get("max").and_then(|v| v.as_f64()).unwrap_or(127.0) as f32;
            let mut b = app.bindings.lock().unwrap();
            b.learning = Some(target.to_string());
            b.learn_min = min;
            b.learn_max = max;
        }
        "unbind" => {
            let target = msg
                .get("target")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "unbind: missing target".to_string())?;
            let mut b = app.bindings.lock().unwrap();
            b.map.remove(target);
            b.learning = None;
            save_bindings(&b);
        }
        "set" => {
            let name = msg
                .get("name")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "set: missing name".to_string())?;
            let value = match msg.get("value") {
                Some(Value::String(s)) => s.clone(),
                Some(other) => other.to_string(),
                None => return Err("set: missing value".to_string()),
            };
            if value.contains(' ') || value.len() > 32 {
                return Err("set: bad value".to_string());
            }
            if let Some(field) = name.strip_prefix("delay.") {
                // delay lives in the audio bridge, not in FluidSynth
                let v: f32 = value
                    .parse()
                    .map_err(|_| "delay: numeric value expected".to_string())?;
                if !app.delay.set(field, v) {
                    return Err(format!("unknown delay param: {field}"));
                }
            } else if name
                .split_once('.')
                .map(|(e, _)| is_dsp_effect(e))
                .unwrap_or(false)
            {
                // DSP-эффекты моста: "<effect>.<param>" или "<effect>.active"
                let (effect, field) = name.split_once('.').unwrap();
                let v: f32 = value
                    .parse()
                    .map_err(|_| format!("{effect}: numeric value expected"))?;
                let mut bank = app.fx.lock().unwrap();
                let fx = bank.entry(effect.to_string()).or_default();
                if field == "active" {
                    fx.active = v != 0.0;
                } else {
                    fx.params.insert(field.to_string(), v);
                }
            } else {
                // only realtime synth.* settings are exposed to the UI
                if !name.starts_with("synth.") || name.contains(' ') {
                    return Err(format!("setting not allowed: {name}"));
                }
                fluid_cmd(&app.fluid_addr, &format!("set {name} {value}")).await?;
            }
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
        "looper" => {
            // MIDI-лупер: {"type":"looper","cmd":"record|stop|play|clear|chan","value":0..15}
            let cmd = msg.get("cmd").and_then(|v| v.as_str()).unwrap_or("");
            match cmd {
                "record" | "stop" | "play" | "clear" | "metronome" | "bpm_up" | "bpm_down"
                | "mute" | "chan_next" | "chan_prev" => {
                    looper_action(app, cmd).await
                }
                "bpm" => {
                    let b = msg.get("value").and_then(|v| v.as_f64()).unwrap_or(120.0) as f32;
                    let mut l = app.looper.lock().unwrap();
                    l.bpm = b.clamp(30.0, 300.0);
                    l.metro_gen += 1;
                }
                "chan" => {
                    let ch = msg
                        .get("value")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0)
                        .clamp(0, 15) as u8;
                    app.looper.lock().unwrap().chan = ch;
                }
                _ => return Err(format!("looper: unknown cmd {cmd}")),
            }
        }
        "zones" => {
            // зоны клавиатуры: {"type":"zones","zones":[{"low":24,"high":47,"chan":1},...]}
            let arr = msg
                .get("zones")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let mut zs = Vec::new();
            for z in arr {
                let low = z.get("low").and_then(|v| v.as_u64()).unwrap_or(24).min(127) as u8;
                let high = z.get("high").and_then(|v| v.as_u64()).unwrap_or(119).min(127) as u8;
                let chan = z
                    .get("chan")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(1)
                    .clamp(0, 15) as u8;
                let shift = z
                    .get("shift")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0)
                    .clamp(-48, 48) as i8;
                if low <= high {
                    zs.push(Zone {
                        low,
                        high,
                        chan,
                        shift,
                    });
                }
            }
            let was_empty = {
                let mut cur = app.zones.lock().unwrap();
                let e = cur.is_empty();
                *cur = zs;
                e
            };
            let now_empty = app.zones.lock().unwrap().is_empty();
            if was_empty && !now_empty {
                // приглушаем канал 0 (клавиатура шлёт ноты прямо в FluidSynth)
                fluid_send(&app.fluid_addr, "cc 0 7 0").await;
            } else if !was_empty && now_empty {
                fluid_send(&app.fluid_addr, "cc 0 7 100").await;
            }
        }
        "fx_preset" => {
            // применить пресет эффектов целиком: {"type":"fx_preset","fx":{...},"delay":{...},
            //   "reverb":bool,"chorus":bool,"chain":[...]}
            if let Some(fxobj) = msg.get("fx").and_then(|v| v.as_object()) {
                let mut bank = app.fx.lock().unwrap();
                for (name, val) in fxobj {
                    if !is_dsp_effect(name) {
                        continue;
                    }
                    if let Some(fx) = bank.get_mut(name) {
                        if let Some(act) = val.get("active").and_then(|v| v.as_bool()) {
                            fx.active = act;
                        }
                        if let Some(obj) = val.as_object() {
                            for (k, pv) in obj {
                                if k == "active" {
                                    continue;
                                }
                                if let Some(f) = pv.as_f64() {
                                    fx.params.insert(k.clone(), f as f32);
                                }
                            }
                        }
                    }
                }
            }
            if let Some(dobj) = msg.get("delay").and_then(|v| v.as_object()) {
                for (k, pv) in dobj {
                    if let Some(f) = pv.as_f64() {
                        app.delay.set(k, f as f32);
                    }
                }
            }
            for eff in ["reverb", "chorus"] {
                if let Some(on) = msg.get(eff).and_then(|v| v.as_bool()) {
                    fluid_send(
                        &app.fluid_addr,
                        &format!("set synth.{eff}.active {}", if on { 1 } else { 0 }),
                    )
                    .await;
                }
            }
            if let Some(arr) = msg.get("chain").and_then(|v| v.as_array()) {
                let order: Vec<String> = arr
                    .iter()
                    .filter_map(|x| x.as_str())
                    .filter(|s| *s == "delay" || is_dsp_effect(s))
                    .map(|s| s.to_string())
                    .collect();
                if !order.is_empty() {
                    *app.chain.lock().unwrap() = order;
                }
            }
        }
        "chain" => {
            // порядок эффектов в мосту: {"type":"chain","order":["overdrive","delay",...]}
            let arr = msg
                .get("order")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let order: Vec<String> = arr
                .iter()
                .filter_map(|x| x.as_str())
                .filter(|s| *s == "delay" || is_dsp_effect(s))
                .map(|s| s.to_string())
                .collect();
            if order.is_empty() {
                return Err("chain: empty order".to_string());
            }
            *app.chain.lock().unwrap() = order;
        }
        other => return Err(format!("unknown command: {other}")),
    }
    Ok(())
}

/// ALSA-seq MIDI monitor: subscribes to every hardware/kernel MIDI input port via
/// `aseqdump` (alsa-utils) and rebroadcasts note events to WebSocket clients so the
/// on-screen keyboard lights up while the user plays.
fn parse_aseqdump_ports(text: &str) -> Vec<String> {
    let mut ports = Vec::new();
    for line in text.lines().skip(1) {
        let line = line.trim_start();
        let mut it = line.split_whitespace();
        let Some(port) = it.next() else { continue };
        if !port.contains(':') {
            continue;
        }
        let rest = line[port.len()..].trim();
        if rest.starts_with("System") {
            continue;
        }
        ports.push(port.to_string());
    }
    ports
}

fn parse_note_line(line: &str) -> Option<(bool, u8, u8)> {
    let is_on = line.contains("Note on");
    let is_off = line.contains("Note off");
    if !is_on && !is_off {
        return None;
    }
    let key: u8 = line
        .split("note ")
        .nth(1)?
        .split(|c: char| !c.is_ascii_digit())
        .next()?
        .parse()
        .ok()?;
    let vel: u8 = line
        .split("velocity ")
        .nth(1)?
        .split(|c: char| !c.is_ascii_digit())
        .next()
        .and_then(|s| s.parse().ok())
        .unwrap_or(if is_on { 100 } else { 0 });
    let on = is_on && vel > 0;
    Some((on, key, vel))
}

/// " 28:0   Note on   0, note 60, velocity 100" -> channel index
fn parse_channel(line: &str) -> u8 {
    // the channel sits before the first comma after the event name
    if let Some(rest) = line.split_once(',') {
        let head = rest.0.trim_end();
        let num: String = head
            .chars()
            .rev()
            .take_while(|c| c.is_ascii_digit())
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        if let Ok(v) = num.parse::<u8>() {
            return v;
        }
    }
    0
}

/// " 28:0   Control change   0, controller 64, value 127" -> (chan, ctrl, value)
fn parse_cc_line(line: &str) -> Option<(u8, u8, u8)> {
    if !line.contains("Control change") {
        return None;
    }
    let ctrl: u8 = line
        .split("controller ")
        .nth(1)?
        .split(|c: char| !c.is_ascii_digit())
        .next()?
        .parse()
        .ok()?;
    let value: u8 = line
        .split("value ")
        .nth(1)?
        .split(|c: char| !c.is_ascii_digit())
        .next()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    Some((parse_channel(line), ctrl, value))
}

async fn monitor_port(app: Arc<App>, port: String) {
    // stdbuf -oL: aseqdump block-buffers stdout when piped, which made the
    // on-screen keyboard lag behind the real key presses
    let child = Command::new("stdbuf")
        .args(["-oL", "aseqdump", "-p", &port])
        .stdout(Stdio::piped())
        .spawn();
    let mut child = match child {
        Ok(c) => c,
        Err(_) => return,
    };
    let Some(stdout) = child.stdout.take() else { return };
    let mut lines = BufReader::new(stdout).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        if let Some((on, key, vel)) = parse_note_line(&line) {
            let _ = app
                .tx
                .send(json!({ "type": "note", "on": on, "key": key, "vel": vel }).to_string());
            if on {
                let chan = parse_channel(&line);
                handle_midi_trigger(&app, "note", key, chan, vel).await;
            }
            forward_zone_note(&app, on, key, vel).await;
            looper_record(&app, on, key, vel);
        } else if let Some((chan, ctrl, value)) = parse_cc_line(&line) {
            // дедбенд ±1 для ручек (param-CC): дребезг потенциометра не должен
            // ни показываться в UI, ни менять громкость/параметры
            if param_cc_allowed(&app, ctrl, value) {
                let _ = app.tx.send(
                    json!({ "type": "cc", "chan": chan, "ctrl": ctrl, "value": value })
                        .to_string(),
                );
                handle_midi_trigger(&app, "cc", ctrl, chan, value).await;
            }
        }
    }
    let _ = child.kill().await;
}

/// Если контроллер (CC) привязан к `param:*`, пропускаем только изменения
/// значения не меньше чем на 2 шага — ±1 это дребезг ручки.
fn param_cc_allowed(app: &App, ctrl: u8, value: u8) -> bool {
    let target = {
        let b = app.bindings.lock().unwrap();
        b.map
            .iter()
            .find(|(k, v)| k.starts_with("param:") && v.kind == "cc" && v.num == ctrl)
            .map(|(k, _)| k.clone())
    };
    let Some(target) = target else { return true };
    let mut last = app.last_param.lock().unwrap();
    let key = format!("{}:{}", ctrl, target);
    match last.get(&key) {
        Some(&prev) if (value as i16 - prev as i16).abs() < 2 => false,
        _ => {
            last.insert(key, value);
            true
        }
    }
}

/// Пересылка ноты в зону: если заданы группы клавиш и нота попадает в одну из
/// них — шлём noteon/noteoff на канал зоны (канал 0 при этом приглушён через CC7=0).
async fn forward_zone_note(app: &Arc<App>, on: bool, key: u8, vel: u8) {
    let zone = {
        let z = app.zones.lock().unwrap();
        if z.is_empty() {
            None
        } else {
            z.iter()
                .find(|z| key >= z.low && key <= z.high)
                .map(|z| (z.chan, z.shift))
        }
    };
    let Some((chan, shift)) = zone else { return };
    let k = (key as i16 + shift as i16).clamp(0, 127) as u8;
    if on {
        fluid_send(&app.fluid_addr, &format!("noteon {chan} {k} {vel}")).await;
    } else {
        fluid_send(&app.fluid_addr, &format!("noteoff {chan} {k}")).await;
    }
}

/// Действия лупера (вызываются и из WS, и из MIDI-биндов "loop:*").
async fn looper_action(app: &Arc<App>, cmd: &str) {
    match cmd {
        "record" => {
            let (play_gen, playing) = {
                let mut l = app.looper.lock().unwrap();
                if l.mode == LoopMode::Recording {
                    let raw = l
                        .rec_start
                        .map(|s| (s.elapsed().as_millis() as i64 + l.rec_phase as i64).max(0) as u32)
                        .unwrap_or(1000)
                        .max(200);
                    finish_loop_length(&mut l, raw);
                    l.rec_start = None;
                    l.rec_phase = 0;
                    l.mode = if l.has_events() {
                        LoopMode::Playing
                    } else {
                        LoopMode::Idle
                    };
                    l.generation += 1;
                    (l.generation, l.mode == LoopMode::Playing)
                } else {
                    let ch = (l.chan as usize).min(15);
                    l.events[ch].clear();
                    if !l.has_events() {
                        l.length_ms = 0;
                    }
                    let now = Instant::now();
                    l.rec_phase = 0;
                    l.grid_phase = 0;
                    if l.metronome {
                        let anchor = *app.metro_anchor.lock().unwrap();
                        if let Some((t_beat, bpm, _)) = anchor {
                            let step = quant_step_ms(l.bpm.max(bpm)) as i64;
                            if step > 0 {
                                let since = now.saturating_duration_since(t_beat).as_millis() as i64;
                                // ближайшая точка сетки (может быть чуть в будущем) — от неё считаем t=0
                                let k = ((since as f64) / (step as f64)).round() as i64;
                                l.rec_phase = (since - k * step) as i32;
                                l.grid_phase = k.rem_euclid(16) as u8;
                            }
                        }
                    }
                    // нота, сыгранная одновременно с «запись» (успела прийти раньше), — в t=0
                    let pre: Vec<(bool, u8, u8)> = {
                        let recent = app.recent_notes.lock().unwrap();
                        recent
                            .iter()
                            .filter(|(t, _, _, _)| now.saturating_duration_since(*t) < Duration::from_millis(90))
                            .map(|(_, on, key, vel)| (*on, *key, *vel))
                            .collect()
                    };
                    for (on, key, vel) in pre {
                        l.events[ch].push(LoopEvent {
                            t_ms: 0,
                            on,
                            key,
                            vel,
                        });
                    }
                    l.rec_start = Some(now);
                    l.mode = LoopMode::Recording;
                    l.generation += 1;
                    // овердаб: другие дорожки продолжают играть, пока пишется новая
                    let play = l.has_events() && l.length_ms > 0;
                    (if play { l.generation } else { 0 }, play)
                }
            };
            if playing {
                spawn_playback_aligned(app, play_gen).await;
            }
        }
        "stop" => {
            let mut l = app.looper.lock().unwrap();
            if l.mode == LoopMode::Recording {
                let raw = l
                    .rec_start
                    .map(|s| (s.elapsed().as_millis() as i64 + l.rec_phase as i64).max(0) as u32)
                    .unwrap_or(1000)
                    .max(200);
                finish_loop_length(&mut l, raw);
                l.rec_start = None;
                l.rec_phase = 0;
            }
            l.mode = LoopMode::Idle;
            l.generation += 1;
        }
        "metronome" => {
            let mut l = app.looper.lock().unwrap();
            l.metronome = !l.metronome;
            l.metro_gen += 1;
        }
        "metronome_on" | "metronome_off" => {
            let mut l = app.looper.lock().unwrap();
            let on = cmd == "metronome_on";
            if l.metronome != on {
                l.metronome = on;
                l.metro_gen += 1;
            }
        }
        "bpm_up" | "bpm_down" => {
            let mut l = app.looper.lock().unwrap();
            let d = if cmd == "bpm_up" { 5.0 } else { -5.0 };
            l.bpm = (l.bpm + d).clamp(30.0, 300.0);
            l.metro_gen += 1;
        }
        "play" => {
            // toggle: если играет — стоп, иначе запуск петли
            let (gen, ok) = {
                let mut l = app.looper.lock().unwrap();
                if l.mode == LoopMode::Playing {
                    l.mode = LoopMode::Idle;
                    l.generation += 1;
                    (0, false)
                } else if !l.has_events() {
                    (0, false)
                } else {
                    l.mode = LoopMode::Playing;
                    l.generation += 1;
                    (l.generation, true)
                }
            };
            if ok {
                spawn_playback_aligned(app, gen).await;
            }
        }
        "clear" => {
            let (gen, playing) = {
                let mut l = app.looper.lock().unwrap();
                let ch = (l.chan as usize).min(15);
                l.events[ch].clear();
                if !l.has_events() {
                    l.length_ms = 0;
                    l.mode = LoopMode::Idle;
                    l.rec_start = None;
                    l.grid_phase = 0;
                }
                l.generation += 1;
                (l.generation, l.mode == LoopMode::Playing)
            };
            if playing {
                spawn_playback_aligned(app, gen).await;
            }
        }
        "mute" | "mute_on" | "mute_off" => {
            let (gen, playing) = {
                let mut l = app.looper.lock().unwrap();
                let ch = (l.chan as usize).min(15);
                let new_val = match cmd {
                    "mute_on" => true,
                    "mute_off" => false,
                    _ => !l.muted[ch],
                };
                l.muted[ch] = new_val;
                l.generation += 1;
                (l.generation, l.mode == LoopMode::Playing)
            };
            if playing {
                spawn_playback_aligned(app, gen).await;
            }
        }
        "chan_next" | "chan_prev" => {
            let mut l = app.looper.lock().unwrap();
            let cur = l.chan as i32;
            let next = cur + if cmd == "chan_next" { 1 } else { -1 };
            l.chan = next.rem_euclid(16) as u8;
        }
        _ => return,
    }
    broadcast_state(app).await;
}

/// Запись события в луп, пока идёт запись.
fn looper_record(app: &App, on: bool, key: u8, vel: u8) {
    let mut l = app.looper.lock().unwrap();
    // всегда помним последние ноты: первая нота может прийти на пару мс раньше команды «запись»
    {
        let mut recent = app.recent_notes.lock().unwrap();
        let now = Instant::now();
        recent.push((now, on, key, vel));
        recent.retain(|(t, _, _, _)| now.duration_since(*t) < Duration::from_millis(200));
    }
    if l.mode == LoopMode::Recording {
        if let Some(start) = l.rec_start {
            // время считаем от точки сетки (origin), а не от момента нажатия «запись»
            let mut t_ms = start.elapsed().as_millis() as i64 + l.rec_phase as i64;
            if l.metronome {
                t_ms = quantize_ms(t_ms.max(0) as u32, quant_step_ms(l.bpm)) as i64;
            }
            let t_ms = t_ms.max(0) as u32;
            let ch = (l.chan as usize).min(15);
            l.events[ch].push(LoopEvent {
                t_ms,
                on,
                key,
                vel,
            });
        }
    }
}

/// Метроном: клики на канале ударных (chan 9 = MIDI Ch 10), акцент на 1-й доле такта.
async fn metronome_loop(app: Arc<App>) {
    let mut next_beat: Option<Instant> = None;
    let mut beat_no: u32 = 0;
    let mut seen_gen: u64 = 0;
    loop {
        let (on, bpm, gen) = {
            let l = app.looper.lock().unwrap();
            (l.metronome, l.bpm, l.metro_gen)
        };
        if gen != seen_gen {
            seen_gen = gen;
            next_beat = None;
            beat_no = 0;
            *app.metro_anchor.lock().unwrap() = None;
        }
        if !on {
            tokio::time::sleep(Duration::from_millis(80)).await;
            continue;
        }
        let period = Duration::from_millis((60000.0 / bpm.clamp(30.0, 300.0)) as u64);
        let now = Instant::now();
        let nb = next_beat.unwrap_or(now);
        if now >= nb {
            let vel = if beat_no % 4 == 0 { 115 } else { 70 };
            fluid_send(&app.fluid_addr, &format!("noteon 9 37 {vel}")).await;
            let a = app.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(40)).await;
                fluid_send(&a.fluid_addr, "noteoff 9 37").await;
            });
            // якорь сетки: момент фактической отправки клика (а не расчётный nb),
            // чтобы дорожки лупера ложились ровно в клики метронома
            *app.metro_anchor.lock().unwrap() = Some((Instant::now(), bpm, beat_no));
            let _ = app.tx.send(json!({ "type": "beat", "beat": beat_no }).to_string());
            beat_no += 1;
            next_beat = Some(nb + period);
        } else {
            let wait = (nb - now).min(Duration::from_millis(15));
            tokio::time::sleep(wait).await;
        }
    }
}

/// Фоновая отдача лупа: гоняет события по кругу, пока режим Playing и та же генерация.
/// Спит до момента `until` (от начала прохода), каждые 40 мс шлёт позицию
/// бегунка в UI; false — если воспроизведение остановлено/сменилась генерация.
async fn loop_wait(app: &Arc<App>, start: Instant, until: Duration, length: u32, gen: u64) -> bool {
    loop {
        let now = start.elapsed();
        if now >= until {
            return true;
        }
        let _ = app.tx.send(
            json!({ "type": "loop_pos", "pos": now.as_millis() as u32, "len": length }).to_string(),
        );
        let chunk = (until - now).min(Duration::from_millis(40));
        tokio::time::sleep(chunk).await;
        let l = app.looper.lock().unwrap();
        if (l.mode != LoopMode::Playing && l.mode != LoopMode::Recording) || l.generation != gen {
            return false;
        }
    }
}

/// Старт воспроизведения с привязкой к сетке метронома: при включённом метрономе
/// ждём начала следующего такта, чтобы t=0 петли совпал с долей клика.
async fn spawn_playback_aligned(app: &Arc<App>, gen: u64) {
    let wait = {
        let anchor = *app.metro_anchor.lock().unwrap();
        let l = app.looper.lock().unwrap();
        if l.metronome {
            match anchor {
                Some((t_beat, bpm, _)) => {
                    let step = quant_step_ms(bpm) as i64;
                    if step > 0 {
                        let now = Instant::now();
                        let since = now.saturating_duration_since(t_beat).as_millis() as i64;
                        // ближайшая точка сетки со смещением grid_phase (t=0 петли)
                        let k_now = (since as f64 / step as f64).ceil() as i64;
                        let delta = (l.grid_phase as i64 - k_now).rem_euclid(16);
                        let target = t_beat + Duration::from_millis(((k_now + delta) * step) as u64);
                        Some(target.saturating_duration_since(now))
                    } else {
                        None
                    }
                }
                None => None,
            }
        } else {
            None
        }
    };
    if let Some(d) = wait {
        if d > Duration::from_millis(5) && d < Duration::from_millis(5000) {
            tokio::time::sleep(d).await;
        }
    }
    let app2 = app.clone();
    tokio::spawn(loop_playback(app2, gen));
}

async fn loop_playback(app: Arc<App>, gen: u64) {
    loop {
        let (items, length) = {
            let l = app.looper.lock().unwrap();
            let playing = l.mode == LoopMode::Playing;
            let recording = l.mode == LoopMode::Recording;
            if (!playing && !recording) || l.generation != gen {
                return;
            }
            let mut items: Vec<(u32, u8, bool, u8, u8)> = Vec::new();
            for ch in 0..16u8 {
                if l.muted[ch as usize] {
                    continue;
                }
                // во время записи не играем записываемый канал (овердаб остальных дорожек)
                if recording && ch == l.chan {
                    continue;
                }
                for ev in &l.events[ch as usize] {
                    items.push((ev.t_ms, ch, ev.on, ev.key, ev.vel));
                }
            }
            items.sort_by_key(|x| x.0);
            (items, l.length_ms.max(200))
        };
        if !(app.looper.lock().unwrap().mode == LoopMode::Playing || app.looper.lock().unwrap().mode == LoopMode::Recording) {
            return;
        }

        if items.is_empty() {
            return;
        }
        let start = Instant::now();
        for (t_ms, ch, on, key, vel) in &items {
            if !loop_wait(&app, start, Duration::from_millis(*t_ms as u64), length, gen).await {
                return;
            }
            let cmd = if *on {
                format!("noteon {ch} {key} {vel}")
            } else {
                format!("noteoff {ch} {key}")
            };
            fluid_send(&app.fluid_addr, &cmd).await;
        }
        if !loop_wait(&app, start, Duration::from_millis(length as u64), length, gen).await {
            return;
        }
    }
}


/// A MIDI event arrived: either store it as the binding being learned,
/// or drive the control bound to it.
async fn handle_midi_trigger(app: &Arc<App>, kind: &str, num: u8, chan: u8, value: u8) {
    let learned = {
        let mut b = app.bindings.lock().unwrap();
        if let Some(target) = b.learning.clone() {
            let (min, max) = (b.learn_min, b.learn_max);
            b.map.insert(
                target,
                Binding {
                    kind: kind.to_string(),
                    num,
                    chan,
                    min,
                    max,
                },
            );
            b.learning = None;
            save_bindings(&b);
            true
        } else {
            false
        }
    };
    if learned {
        broadcast_state(app).await;
        return;
    }

    let matched = {
        let b = app.bindings.lock().unwrap();
        b.map
            .iter()
            .find(|(_, bd)| bd.kind == kind && bd.num == num && bd.chan == chan)
            .map(|(k, bd)| (k.clone(), bd.min, bd.max))
    };
    let Some((target, min, max)) = matched else {
        return;
    };

    if let Some(setting) = target.strip_prefix("param:") {
        // knobs: CC 0..127 mapped onto [min, max]; buttons (note) are ignored.
        // Дребезг (±1) уже отфильтрован в param_cc_allowed().
        if kind == "cc" {
            let v = min + (value as f32 / 127.0) * (max - min);
            apply_param(app, setting, v).await;
        }
    } else if let Some(effect) = target.strip_prefix("fx:") {
        if kind == "cc" {
            // абсолютная логика: 127 = вкл, 0 = выкл; промежуточные значения
            // (дребезг/шум ручки) игнорируем
            if value >= 120 {
                set_effect(app, effect, true).await;
            } else if value <= 8 {
                set_effect(app, effect, false).await;
            }
        } else {
            toggle_effect(app, effect).await;
        }
    } else if let Some(action) = target.strip_prefix("loop:") {
        if kind == "cc" {
            // абсолютная логика для переключателей (метроном, мьют): 127 = вкл, 0 = выкл;
            // остальные действия (кнопки/транспорт) срабатывают только по 127 (нажатие)
            if action == "metronome" || action == "mute" {
                if value >= 120 {
                    looper_action(app, &format!("{action}_on")).await;
                } else if value <= 8 {
                    looper_action(app, &format!("{action}_off")).await;
                }
            } else if value >= 120 {
                looper_action(app, action).await;
            }
        } else {
            looper_action(app, action).await;
        }
    } else if target == "act:preset_next" || target == "act:preset_prev" {
        let pressed = if kind == "cc" { value >= 120 } else { true };
        if pressed {
            change_preset(app, target == "act:preset_next", chan).await;
        }
    }
}

/// Fire-and-forget shell command: `set …` produces no output, so there is no
/// need to wait for the idle timeout (which made knob streams lag badly).
async fn fluid_send(addr: &str, cmd: &str) {
    if let Ok(Ok(mut stream)) =
        tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(addr)).await
    {
        let _ = stream.write_all(format!("{cmd}\n").as_bytes()).await;
        let _ = stream.flush().await;
    }
}

/// Мягкий лимитер с линейной зоной: до 0.75 полной шкалы сигнал не искажается
/// вообще, выше — плавно ужимается до 1.0 (tanh). Прежний tanh на всём
/// диапазоне давал слышимую нелинейность на обычных аккордах.
fn soft_limit(x: f32) -> f32 {
    const T: f32 = 0.75;
    let a = x.abs();
    if a <= T {
        x
    } else {
        let y = T + (1.0 - T) * ((a - T) / (1.0 - T)).tanh();
        y.min(1.0).copysign(x)
    }
}

async fn apply_param(app: &Arc<App>, setting: &str, value: f32) {
    if setting == "gain" {
        fluid_send(
            &app.fluid_addr,
            &format!("set synth.gain {:.3}", value.clamp(0.0, 5.0)),
        )
        .await;
    } else if let Some(field) = setting.strip_prefix("delay.") {
        app.delay.set(field, value);
    } else if let Some((effect, field)) = setting.split_once('.') {
        if is_dsp_effect(effect) {
            if let Some(fx) = app.fx.lock().unwrap().get_mut(effect) {
                fx.params.insert(field.to_string(), value);
            }
        } else if setting.starts_with("synth.") {
            fluid_send(&app.fluid_addr, &format!("set {setting} {value:.3}")).await;
        }
    } else if setting.starts_with("synth.") {
        fluid_send(&app.fluid_addr, &format!("set {setting} {value:.3}")).await;
    }
    // light-weight update instead of a full state re-read (state takes ~100 ms
    // and is too slow for a knob stream)
    let _ = app.tx.send(
        json!({ "type": "param", "setting": setting, "value": value }).to_string(),
    );
}

async fn change_preset(app: &Arc<App>, next: bool, chan: u8) {
    let Ok(st) = read_state(&app.fluid_addr, &app.delay).await else {
        return;
    };
    if st.presets.is_empty() {
        return;
    }
    // presets repeat drum kits per bank; look up by the current preset name
    let cur = st.channels.iter().find(|c| c.chan == chan).map(|c| c.preset.clone());
    let idx = cur
        .and_then(|name| st.presets.iter().position(|p| p.name == name))
        .unwrap_or(0);
    let n = st.presets.len();
    let new_idx = if next { (idx + 1) % n } else { (idx + n - 1) % n };
    let p = &st.presets[new_idx];
    let _ = fluid_cmd(
        &app.fluid_addr,
        &format!("select {chan} {} {} {}", p.font, p.bank, p.prog),
    )
    .await;
    broadcast_state(app).await;
}

async fn set_effect(app: &Arc<App>, effect: &str, on: bool) {
    match effect {
        "delay" => {
            app.delay.set("active", if on { 1.0 } else { 0.0 });
        }
        "reverb" | "chorus" => {
            fluid_send(
                &app.fluid_addr,
                &format!("set synth.{effect}.active {}", if on { 1 } else { 0 }),
            )
            .await;
        }
        _ if is_dsp_effect(effect) => {
            if let Some(fx) = app.fx.lock().unwrap().get_mut(effect) {
                fx.active = on;
            }
        }
        _ => return,
    }
    broadcast_state(app).await;
}

async fn toggle_effect(app: &Arc<App>, effect: &str) {
    match effect {
        "delay" => {
            let next = !app.delay.active();
            app.delay.set("active", if next { 1.0 } else { 0.0 });
        }
        "reverb" | "chorus" => {
            let Ok(cur) = fluid_cmd(&app.fluid_addr, &format!("get synth.{effect}.active")).await
            else {
                return;
            };
            let next = cur.trim() != "1";
            let _ = fluid_cmd(
                &app.fluid_addr,
                &format!("set synth.{effect}.active {}", if next { 1 } else { 0 }),
            )
            .await;
        }
        _ if is_dsp_effect(effect) => {
            if let Some(fx) = app.fx.lock().unwrap().get_mut(effect) {
                fx.active = !fx.active;
            }
        }
        _ => return,
    }
    broadcast_state(app).await;
}

async fn monitor_loop(app: Arc<App>) {
    loop {
        if let Ok(out) = Command::new("aseqdump").arg("-l").output().await {
            let text = String::from_utf8_lossy(&out.stdout).to_string();
            for port in parse_aseqdump_ports(&text) {
                let fresh = {
                    let mut set = app.monitored.lock().unwrap();
                    set.insert(port.clone())
                };
                if fresh {
                    let app2 = app.clone();
                    let p = port.clone();
                    tokio::spawn(async move {
                        monitor_port(app2.clone(), p.clone()).await;
                        app2.monitored.lock().unwrap().remove(&p);
                    });
                }
            }
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

/// Audio bridge + VU meter: FluidSynth plays into the ALSA loopback card
/// (`LOOPBACK_IN` names its capture side), the bridge copies the stream to the
/// real output (`AUDIO_OUT`) and broadcasts peak levels as `{"type":"level"}`.
async fn run_bridge(app: &Arc<App>, in_dev: &str, out_dev: &str) -> Result<(), String> {
    let mut rec = Command::new("arecord")
        .args([
            "-D",
            in_dev,
            "-f",
            "S16_LE",
            "-r",
            "48000",
            "-c",
            "2",
            "-t",
            "raw",
            "-q",
            "--buffer-time=32000",
            "--period-time=8000",
        ])
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("arecord: {e}"))?;
    let mut play = Command::new("aplay")
        .args([
            "-D",
            out_dev,
            "-f",
            "S16_LE",
            "-r",
            "48000",
            "-c",
            "2",
            "-t",
            "raw",
            "-q",
            "--buffer-time=32000",
            "--period-time=8000",
        ])
        .stdin(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("aplay: {e}"))?;

    let mut stdout = rec.stdout.take().ok_or("no arecord stdout")?;
    let mut stdin = play.stdin.take().ok_or("no aplay stdin")?;

    // открыть ALSA-миксеры на максимум (PCM + softvol-буст из /etc/asound.conf);
    // softvol-контрол создаётся только при первом открытии устройства, поэтому ретраим
    let boost = std::env::var("AUDIO_BOOST").unwrap_or_else(|_| "75%".to_string());
    let card = std::env::var("AUDIO_CARD").unwrap_or_else(|_| "Headphones".to_string());
    tokio::spawn(async move {
        for _ in 0..20 {
            tokio::time::sleep(Duration::from_millis(400)).await;
            let _ = Command::new("amixer")
                .args(["-c", &card, "sset", "PCM", "100%"])
                .output()
                .await;
            let ok = Command::new("amixer")
                .args(["-c", &card, "sset", "AudioPiBoost", &boost])
                .output()
                .await
                .map(|o| o.status.success())
                .unwrap_or(false);
            if ok {
                break;
            }
        }
    });
    // усиление и мягкий лимитер (tanh) прямо в мосту: громко, но без жёсткого
    // клиппинга, который давал «треск» при boost-е через ALSA softvol
    let gain: f32 = std::env::var("AUDIO_GAIN")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(2.0_f32)
        .clamp(0.0_f32, 8.0_f32);
    let mut buf = vec![0u8; 2048]; // 512 stereo frames ≈ 10.7 ms
    let mut out_buf = vec![0u8; 2048];
    let mut last_sent = Instant::now() - Duration::from_millis(100);

    let mut dsp = Dsp::new();

    loop {
        let n = stdout.read(&mut buf).await.map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("capture stream closed".to_string());
        }
        let frames = n / 4;
        let delay_on = app.delay.active();
        let delay_samples = ((app.delay.time_ms() / 1000.0 * 48000.0).round() as usize)
            .clamp(1, 65535);
        let fb = app.delay.feedback();
        let mix = app.delay.mix();
        let snap = {
            let fx = app.fx.lock().unwrap();
            let order = app.chain.lock().unwrap().clone();
            Snap::build(&fx, &order, delay_on, delay_samples, fb, mix)
        };

        let mut peak_l: i32 = 0;
        let mut peak_r: i32 = 0;

        for i in 0..frames {
            let l = i16::from_le_bytes([buf[i * 4], buf[i * 4 + 1]]) as f32 / 32768.0;
            let r = i16::from_le_bytes([buf[i * 4 + 2], buf[i * 4 + 3]]) as f32 / 32768.0;
            let (l, r) = dsp.process(l, r, &snap);
            let oi = (soft_limit(l * gain).clamp(-1.0, 1.0) * 32767.0) as i16;
            let oj = (soft_limit(r * gain).clamp(-1.0, 1.0) * 32767.0) as i16;
            out_buf[i * 4..i * 4 + 2].copy_from_slice(&oi.to_le_bytes());
            out_buf[i * 4 + 2..i * 4 + 4].copy_from_slice(&oj.to_le_bytes());
            peak_l = peak_l.max((oi as i32).abs());
            peak_r = peak_r.max((oj as i32).abs());
        }
        stdin
            .write_all(&out_buf[..n])
            .await
            .map_err(|e| format!("aplay write: {e}"))?;

        if last_sent.elapsed() >= Duration::from_millis(50) {
            let norm = |p: i32| -> f32 {
                let v = (p as f32 / 32768.0).clamp(0.0, 1.0);
                (v.sqrt() * 1000.0).round() / 1000.0
            };
            let _ = app.tx.send(
                json!({ "type": "level", "l": norm(peak_l), "r": norm(peak_r) }).to_string(),
            );
            last_sent = Instant::now();
        }
    }
}

async fn audio_bridge_loop(app: Arc<App>) {
    let in_dev =
        std::env::var("LOOPBACK_IN").unwrap_or_else(|_| "hw:Loopback,1,0".to_string());
    let out_dev = std::env::var("AUDIO_OUT").unwrap_or_else(|_| "hw:0,0".to_string());
    loop {
        if let Err(err) = run_bridge(&app, &in_dev, &out_dev).await {
            eprintln!("audio bridge ({in_dev} -> {out_dev}): {err}");
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

async fn ws_handler(ws: WebSocketUpgrade, State(app): State<Arc<App>>) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws(socket, app))
}

async fn handle_ws(socket: WebSocket, app: Arc<App>) {
    let (mut sink, mut stream) = socket.split();
    let mut rx = app.tx.subscribe();

    match read_state(&app.fluid_addr, &app.delay).await {
        Ok(mut st) => {
            apply_bindings(&app, &mut st);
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
    match read_state(&app.fluid_addr, &app.delay).await {
        Ok(mut st) => {
            apply_bindings(&app, &mut st);
            Json(json!({ "state": st }))
        }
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

    let (tx, _) = broadcast::channel::<String>(256);
    let app = Arc::new(App {
        fluid_addr,
        tx,
        monitored: StdMutex::new(HashSet::new()),
        delay: Arc::new(DelayParams::new()),
        bindings: StdMutex::new(Bindings {
            map: load_bindings(),
            ..Bindings::default()
        }),
        last_param: StdMutex::new(HashMap::new()),
        fx: Arc::new(StdMutex::new(default_fx())),
        chain: StdMutex::new({
            let mut v: Vec<String> = fx::DSP_EFFECTS.iter().map(|s| s.to_string()).collect();
            v.push("delay".to_string());
            v
        }),
        zones: StdMutex::new(Vec::new()),
        looper: StdMutex::new(LooperState::default()),
        metro_anchor: StdMutex::new(None),
        recent_notes: StdMutex::new(Vec::new()),
    });

    tokio::spawn(monitor_loop(app.clone()));
    tokio::spawn(metronome_loop(app.clone()));
    if std::env::var("AUDIO_BRIDGE").unwrap_or_else(|_| "0".to_string()) != "0" {
        tokio::spawn(audio_bridge_loop(app.clone()));
    }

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
