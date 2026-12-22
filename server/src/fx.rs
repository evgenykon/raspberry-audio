//! DSP effects for the audio bridge (all "new" pedals) plus their state model.
//! FluidSynth itself only offers reverb and chorus; everything else here runs
//! in-line in the bridge loop, sample by sample.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Effects implemented in this module (order = library order after the 3 FluidSynth/bridge ones).
pub const DSP_EFFECTS: &[&str] = &[
    "overdrive",
    "amp",
    "cabinet",
    "wah",
    "filter",
    "eq",
    "compressor",
    "limiter",
    "flanger",
    "phaser",
    "tremolo",
    "ringmod",
    "bitcrush",
];

/// name, default, min, max
pub fn param_spec(effect: &str) -> &'static [(&'static str, f32, f32, f32)] {
    match effect {
        "overdrive" => &[("drive", 0.5, 0.0, 1.0), ("level", 0.7, 0.0, 1.0)],
        "amp" => &[
            ("gain", 0.5, 0.0, 1.0),
            ("tone", 0.5, 0.0, 1.0),
            ("level", 0.7, 0.0, 1.0),
        ],
        "cabinet" => &[("body", 0.5, 0.0, 1.0), ("presence", 0.5, 0.0, 1.0)],
        "wah" => &[("sens", 0.6, 0.0, 1.0), ("resonance", 0.6, 0.0, 1.0)],
        "filter" => &[("cutoff", 2500.0, 100.0, 8000.0), ("resonance", 0.3, 0.0, 1.0)],
        "eq" => &[("low", 1.0, 0.0, 2.0), ("mid", 1.0, 0.0, 2.0), ("high", 1.0, 0.0, 2.0)],
        "compressor" => &[
            ("threshold", 0.5, 0.0, 1.0),
            ("ratio", 4.0, 1.0, 10.0),
            ("makeup", 0.3, 0.0, 1.0),
        ],
        "limiter" => &[
            ("threshold", 0.7, 0.0, 1.0),
            ("release", 0.2, 0.01, 1.0),
            ("makeup", 0.2, 0.0, 1.0),
        ],
        "flanger" => &[
            ("rate", 0.3, 0.05, 2.0),
            ("depth", 0.5, 0.0, 1.0),
            ("feedback", 0.4, 0.0, 0.9),
        ],
        "phaser" => &[
            ("rate", 0.4, 0.05, 2.0),
            ("depth", 0.6, 0.0, 1.0),
            ("feedback", 0.3, 0.0, 0.9),
        ],
        "tremolo" => &[("rate", 4.0, 0.1, 12.0), ("depth", 0.6, 0.0, 1.0)],
        "ringmod" => &[("freq", 440.0, 20.0, 2000.0), ("mix", 0.5, 0.0, 1.0)],
        "bitcrush" => &[
            ("bits", 8.0, 2.0, 16.0),
            ("downsample", 4.0, 1.0, 32.0),
            ("mix", 0.7, 0.0, 1.0),
        ],
        _ => &[],
    }
}

pub fn is_dsp_effect(effect: &str) -> bool {
    DSP_EFFECTS.contains(&effect)
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct FxState {
    #[serde(default)]
    pub active: bool,
    #[serde(flatten)]
    pub params: HashMap<String, f32>,
}

pub type FxBank = HashMap<String, FxState>;

pub fn default_fx() -> FxBank {
    let mut bank = FxBank::new();
    for effect in DSP_EFFECTS {
        let mut params = HashMap::new();
        for (name, def, _, _) in param_spec(effect) {
            params.insert((*name).to_string(), *def);
        }
        bank.insert(
            (*effect).to_string(),
            FxState {
                active: false,
                params,
            },
        );
    }
    bank
}

fn get(fx: &FxBank, effect: &str, param: &str) -> f32 {
    fx.get(effect)
        .and_then(|s| s.params.get(param).copied())
        .unwrap_or(0.0)
}

fn on(fx: &FxBank, effect: &str) -> bool {
    fx.get(effect).map(|s| s.active).unwrap_or(false)
}

/// Per-chunk parameter snapshot (avoids hashing per sample).
pub struct Snap {
    od: (bool, f32, f32),
    amp: (bool, f32, f32, f32),
    cab: (bool, f32, f32),
    wah: (bool, f32, f32),
    flt: (bool, f32, f32),
    eq: (bool, f32, f32, f32),
    comp: (bool, f32, f32, f32),
    lim: (bool, f32, f32, f32),
    flanger: (bool, f32, f32, f32),
    phaser: (bool, f32, f32, f32),
    trem: (bool, f32, f32),
    ring: (bool, f32, f32),
    crush: (bool, f32, f32, f32),
    /// активные шаги в порядке цепи (1..12 — DSP-эффекты, 13 — delay)
    steps: Vec<u8>,
    delay_len: usize,
    delay_fb: f32,
    delay_mix: f32,
}

impl Snap {
    /// Порядок обработки задаётся цепью из UI (reverb/chorus живут в FluidSynth
    /// и всегда идут до моста, поэтому в steps не попадают).
    pub fn build(
        fx: &FxBank,
        order: &[String],
        delay_on: bool,
        delay_len: usize,
        delay_fb: f32,
        delay_mix: f32,
    ) -> Self {
        let mut s = Self::from(fx);
        let mut steps = Vec::new();
        for name in order {
            match name.as_str() {
                "overdrive" if s.od.0 => steps.push(1),
                "amp" if s.amp.0 => steps.push(2),
                "cabinet" if s.cab.0 => steps.push(3),
                "wah" if s.wah.0 => steps.push(4),
                "filter" if s.flt.0 => steps.push(5),
                "eq" if s.eq.0 => steps.push(6),
                "compressor" if s.comp.0 => steps.push(7),
                "limiter" if s.lim.0 => steps.push(14),
                "flanger" if s.flanger.0 => steps.push(8),
                "phaser" if s.phaser.0 => steps.push(9),
                "tremolo" if s.trem.0 => steps.push(10),
                "ringmod" if s.ring.0 => steps.push(11),
                "bitcrush" if s.crush.0 => steps.push(12),
                "delay" if delay_on => steps.push(13),
                _ => {}
            }
        }
        s.steps = steps;
        s.delay_len = delay_len;
        s.delay_fb = delay_fb;
        s.delay_mix = delay_mix;
        s
    }

    pub fn from(fx: &FxBank) -> Self {
        Snap {
            steps: Vec::new(),
            delay_len: 14400,
            delay_fb: 0.35,
            delay_mix: 0.35,
            od: (
                on(fx, "overdrive"),
                get(fx, "overdrive", "drive"),
                get(fx, "overdrive", "level"),
            ),
            amp: (
                on(fx, "amp"),
                get(fx, "amp", "gain"),
                get(fx, "amp", "tone"),
                get(fx, "amp", "level"),
            ),
            cab: (
                on(fx, "cabinet"),
                get(fx, "cabinet", "body"),
                get(fx, "cabinet", "presence"),
            ),
            wah: (
                on(fx, "wah"),
                get(fx, "wah", "sens"),
                get(fx, "wah", "resonance"),
            ),
            flt: (
                on(fx, "filter"),
                get(fx, "filter", "cutoff"),
                get(fx, "filter", "resonance"),
            ),
            eq: (
                on(fx, "eq"),
                get(fx, "eq", "low"),
                get(fx, "eq", "mid"),
                get(fx, "eq", "high"),
            ),
            comp: (
                on(fx, "compressor"),
                get(fx, "compressor", "threshold"),
                get(fx, "compressor", "ratio"),
                get(fx, "compressor", "makeup"),
            ),
            lim: (
                on(fx, "limiter"),
                get(fx, "limiter", "threshold"),
                get(fx, "limiter", "release"),
                get(fx, "limiter", "makeup"),
            ),
            flanger: (
                on(fx, "flanger"),
                get(fx, "flanger", "rate"),
                get(fx, "flanger", "depth"),
                get(fx, "flanger", "feedback"),
            ),
            phaser: (
                on(fx, "phaser"),
                get(fx, "phaser", "rate"),
                get(fx, "phaser", "depth"),
                get(fx, "phaser", "feedback"),
            ),
            trem: (
                on(fx, "tremolo"),
                get(fx, "tremolo", "rate"),
                get(fx, "tremolo", "depth"),
            ),
            ring: (
                on(fx, "ringmod"),
                get(fx, "ringmod", "freq"),
                get(fx, "ringmod", "mix"),
            ),
            crush: (
                on(fx, "bitcrush"),
                get(fx, "bitcrush", "bits"),
                get(fx, "bitcrush", "downsample"),
                get(fx, "bitcrush", "mix"),
            ),
        }
    }
}

const SR: f32 = 48000.0;
const FL_LEN: usize = 4096;
const DELAY_LEN: usize = 65536;

/// Stateful DSP chain. `process` is called per stereo sample.
pub struct Dsp {
    // simple state-variable filters: [low, band]
    svf_l: [f32; 2],
    svf_r: [f32; 2],
    wah_l: [f32; 2],
    wah_r: [f32; 2],
    wah_env: f32,
    cab_lp: [f32; 4], // l1, l2, r1, r2
    cab_hp: [f32; 2],
    amp_lp: [f32; 2],
    eq_l: [f32; 2],
    eq_r: [f32; 2],
    comp_env: [f32; 2],
    fl_l: Vec<f32>,
    fl_r: Vec<f32>,
    fl_w: usize,
    ph_fb: [f32; 2],
    ap: [[f32; 4]; 2], // 4 allpass stages per channel: state
    ph_trem: f32,
    ph_fl: f32,
    ph_ph: f32,
    ph_ring: f32,
    bc_hold: [f32; 2],
    bc_cnt: u32,
    lim_env: f32,
    lim_gain: f32,
    dl: Vec<f32>,
    dr: Vec<f32>,
    dw: usize,
}

impl Dsp {
    pub fn new() -> Self {
        Self {
            svf_l: [0.0; 2],
            svf_r: [0.0; 2],
            wah_l: [0.0; 2],
            wah_r: [0.0; 2],
            wah_env: 0.0,
            cab_lp: [0.0; 4],
            cab_hp: [0.0; 2],
            amp_lp: [0.0; 2],
            eq_l: [0.0; 2],
            eq_r: [0.0; 2],
            comp_env: [0.0; 2],
            fl_l: vec![0.0; FL_LEN],
            fl_r: vec![0.0; FL_LEN],
            fl_w: 0,
            ph_fb: [0.0; 2],
            ap: [[0.0; 4]; 2],
            ph_trem: 0.0,
            ph_fl: 0.0,
            ph_ph: 0.0,
            ph_ring: 0.0,
            bc_hold: [0.0; 2],
            bc_cnt: 0,
            lim_env: 0.0,
            lim_gain: 1.0,
            dl: vec![0.0; DELAY_LEN],
            dr: vec![0.0; DELAY_LEN],
            dw: 0,
        }
    }

    fn svf(s: &mut [f32; 2], x: f32, cutoff: f32, res: f32) -> f32 {
        let f = 2.0 * (std::f32::consts::PI * cutoff.clamp(20.0, SR * 0.45) / SR).sin();
        let q = 2.0 - 1.85 * res.clamp(0.0, 1.0);
        s[0] += f * s[1];
        let high = x - s[0] - q * s[1];
        s[1] += f * high;
        s[0]
    }

    fn lp1(prev: &mut f32, x: f32, cutoff: f32) -> f32 {
        let k = 1.0 - (-2.0 * std::f32::consts::PI * cutoff / SR).exp();
        *prev += k * (x - *prev);
        *prev
    }

    pub fn process(&mut self, mut l: f32, mut r: f32, p: &Snap) -> (f32, f32) {
        for &step in &p.steps {
            match step {
                // overdrive
                1 => {
                    let g = 1.0 + p.od.1 * 24.0;
                    let norm = g.tanh().max(0.001);
                    l = ((l * g).tanh() / norm) * p.od.2;
                    r = ((r * g).tanh() / norm) * p.od.2;
                }
                // amp: pre gain + saturation + tone lowpass
                2 => {
                    let g = 1.0 + p.amp.1 * 12.0;
                    let fc = 800.0 + p.amp.2 * 4500.0;
                    l = Self::lp1(&mut self.amp_lp[0], (l * g).tanh() * 0.85, fc) * p.amp.3;
                    r = Self::lp1(&mut self.amp_lp[1], (r * g).tanh() * 0.85, fc) * p.amp.3;
                }
                // cabinet: HP ~110 Hz + 2-pole LP, body = low shelf, presence = cutoff
                3 => {
                    let fc = 1500.0 + p.cab.2 * 4000.0;
                    for (i, x) in [l, r].iter().enumerate() {
                        let hp = *x - Self::lp1(&mut self.cab_hp[i], *x, 110.0);
                        let y1 = Self::lp1(&mut self.cab_lp_mut(i, 0), hp, fc);
                        let y2 = Self::lp1(&mut self.cab_lp_mut(i, 1), y1, fc);
                        let low = Self::lp1(&mut self.cab_hp[i], y2, 300.0);
                        let out = y2 + low * (p.cab.1 - 0.5) * 1.2;
                        if i == 0 {
                            l = out;
                        } else {
                            r = out;
                        }
                    }
                }
                // auto-wah: envelope follower drives an SVF
                4 => {
                    let x = (l.abs() + r.abs()) * 0.5;
                    self.wah_env += 0.002 * (x - self.wah_env);
                    let env = (self.wah_env * (4.0 + p.wah.1 * 24.0)).min(1.0);
                    let cutoff = 300.0 + env * 2200.0;
                    l = Self::svf(&mut self.wah_l, l, cutoff, 0.35 + p.wah.2 * 0.6);
                    r = Self::svf(&mut self.wah_r, r, cutoff, 0.35 + p.wah.2 * 0.6);
                }
                // filter (lowpass)
                5 => {
                    l = Self::svf(&mut self.svf_l, l, p.flt.1, p.flt.2);
                    r = Self::svf(&mut self.svf_r, r, p.flt.1, p.flt.2);
                }
                // 3-band EQ (neutral at 1.0)
                6 => {
                    let (gl, gm, gh) = (p.eq.1, p.eq.2, p.eq.3);
                    for (i, x) in [l, r].iter().enumerate() {
                        let st = if i == 0 { &mut self.eq_l } else { &mut self.eq_r };
                        let low = Self::lp1(&mut st[0], *x, 250.0);
                        let rest = *x - low;
                        let mid = Self::lp1(&mut st[1], rest, 4000.0);
                        let high = rest - mid;
                        let y = low * gl + mid * gm + high * gh;
                        if i == 0 {
                            l = y;
                        } else {
                            r = y;
                        }
                    }
                }
                // compressor
                7 => {
                    let th_db = -40.0 + p.comp.1 * 40.0;
                    let th = 10f32.powf(th_db / 20.0);
                    let ratio = p.comp.2.max(1.0);
                    let makeup = 1.0 + p.comp.3 * 3.0;
                    for (i, x) in [l, r].iter().enumerate() {
                        let a = x.abs();
                        let coef = if a > self.comp_env[i] { 0.01 } else { 0.0004 };
                        self.comp_env[i] += coef * (a - self.comp_env[i]);
                        let env = self.comp_env[i].max(1e-5);
                        let g = if env > th {
                            (th + (env - th) / ratio) / env
                        } else {
                            1.0
                        };
                        let y = x * g * makeup;
                        if i == 0 {
                            l = y;
                        } else {
                            r = y;
                        }
                    }
                }
                // flanger: modulated short delay with feedback
                8 => {
                    self.ph_fl = (self.ph_fl + p.flanger.1 / SR) % 1.0;
                    let lfo = 0.5 + 0.5 * (2.0 * std::f32::consts::PI * self.ph_fl).sin();
                    let delay_samp = (0.0005 + lfo * p.flanger.2 * 0.007) * SR;
                    let d = delay_samp.max(1.0) as usize;
                    let rl = (self.fl_w + FL_LEN - d) % FL_LEN;
                    let fb = p.flanger.3;
                    let dl = self.fl_l[rl];
                    let dr = self.fl_r[rl];
                    self.fl_l[self.fl_w] = l + dl * fb;
                    self.fl_r[self.fl_w] = r + dr * fb;
                    self.fl_w = (self.fl_w + 1) % FL_LEN;
                    l = l * 0.7 + dl * 0.7;
                    r = r * 0.7 + dr * 0.7;
                }
                // phaser: 4 cascaded allpass stages with LFO-modulated coefficient
                9 => {
                    self.ph_ph = (self.ph_ph + p.phaser.1 / SR) % 1.0;
                    let lfo = 0.5 + 0.5 * (2.0 * std::f32::consts::PI * self.ph_ph).sin();
                    let fc = 300.0 + lfo * p.phaser.2 * 1800.0;
                    let w = (std::f32::consts::PI * fc / SR).tan();
                    let a = (1.0 - w) / (1.0 + w);
                    let fb = p.phaser.3;
                    for (ch, x) in [l, r].iter().enumerate() {
                        let mut y = *x + self.ph_fb[ch] * fb;
                        for s in 0..4 {
                            let z = self.ap[ch][s];
                            let out = -a * y + z;
                            self.ap[ch][s] = y + a * out;
                            y = out;
                        }
                        self.ph_fb[ch] = y.clamp(-1.0, 1.0);
                        if ch == 0 {
                            l = *x * 0.5 + y * 0.5;
                        } else {
                            r = *x * 0.5 + y * 0.5;
                        }
                    }
                }
                // tremolo
                10 => {
                    self.ph_trem = (self.ph_trem + p.trem.1 / SR) % 1.0;
                    let lfo = 0.5 + 0.5 * (2.0 * std::f32::consts::PI * self.ph_trem).sin();
                    let g = 1.0 - p.trem.2 * (1.0 - lfo);
                    l *= g;
                    r *= g;
                }
                // ring modulator
                11 => {
                    self.ph_ring = (self.ph_ring + p.ring.1 / SR) % 1.0;
                    let c = (2.0 * std::f32::consts::PI * self.ph_ring).sin();
                    let m = p.ring.2;
                    l = l * (1.0 - m) + l * c * m;
                    r = r * (1.0 - m) + r * c * m;
                }
                // bitcrusher (sample & hold + quantisation)
                12 => {
                    let ds = p.crush.2.max(1.0) as u32;
                    let bits = p.crush.1.clamp(2.0, 16.0);
                    let levels = 2f32.powf(bits - 1.0);
                    self.bc_cnt += 1;
                    if self.bc_cnt >= ds {
                        self.bc_cnt = 0;
                        self.bc_hold[0] = (l * levels).round() / levels;
                        self.bc_hold[1] = (r * levels).round() / levels;
                    }
                    let m = p.crush.3;
                    l = l * (1.0 - m) + self.bc_hold[0] * m;
                    r = r * (1.0 - m) + self.bc_hold[1] * m;
                }
                // limiter: мягкий пиковый лимитер (быстрая атака, плавное восстановление)
                14 => {
                    let th_db = -30.0 + p.lim.1 * 30.0;
                    let th = 10f32.powf(th_db / 20.0);
                    let rel = (p.lim.2.max(0.01) * SR).max(2.0);
                    let makeup = 1.0 + p.lim.3 * 2.0;
                    let peak = l.abs().max(r.abs());
                    if peak > self.lim_env {
                        self.lim_env = peak;
                    } else {
                        self.lim_env += (peak - self.lim_env) / rel;
                    }
                    let target = if self.lim_env > th { th / self.lim_env } else { 1.0 };
                    if target < self.lim_gain {
                        self.lim_gain += (target - self.lim_gain) * 0.35;
                    } else {
                        self.lim_gain += (target - self.lim_gain) / rel.max(2.0);
                    }
                    let g = self.lim_gain * makeup;
                    l *= g;
                    r *= g;
                }
                // delay (echo) — на своём месте в цепи
                13 => {
                    let len = DELAY_LEN;
                    let d = p.delay_len.clamp(1, len - 1);
                    let rl = (self.dw + len - d) % len;
                    let dl = self.dl[rl];
                    let dr = self.dr[rl];
                    let ol = l + dl * p.delay_mix;
                    let or = r + dr * p.delay_mix;
                    self.dl[self.dw] = l + dl * p.delay_fb;
                    self.dr[self.dw] = r + dr * p.delay_fb;
                    self.dw = (self.dw + 1) % len;
                    l = ol;
                    r = or;
                }
                _ => {}
            }
        }
        (l, r)
    }

    #[inline]
    fn cab_lp_mut(&mut self, ch: usize, stage: usize) -> &mut f32 {
        &mut self.cab_lp[ch * 2 + stage]
    }
}
