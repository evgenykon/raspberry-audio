// raspberry-audio UI: talks WebSocket to the Rust audio-server on :3000
// One script for two pages: body[data-page="main"] and body[data-page="settings"].
(function () {
  "use strict";

  const params = new URLSearchParams(location.search);
  const WS_URL = params.get("ws") || `ws://${location.hostname}:3000/ws`;
  const $ = (id) => document.getElementById(id);

  const el = {
    status: $("status"),
    error: $("error"),
    // main page
    presetSelect: $("presetSelect"),
    piano: $("piano"),
    zoneStrip: $("zoneStrip"),
    zoneEditor: $("zoneEditor"),
    zoneAddBtn: $("zoneAddBtn"),
    midiSignals: $("midiSignals"),
    gain: $("gain"),
    gainValue: $("gainValue"),
    vuL: $("vuL"),
    vuR: $("vuR"),
    fxChain: $("fxChain"),
    fxPresetSelect: $("fxPresetSelect"),
    fxPresetSave: $("fxPresetSave"),
    fxPresetDelete: $("fxPresetDelete"),
    fxLibrary: $("fxLibrary"),
    fxLibraryBody: $("fxLibraryBody"),
    fxDialog: $("fxDialog"),
    fxDialogTitle: $("fxDialogTitle"),
    fxDialogBody: $("fxDialogBody"),
    loopRec: $("loopRec"),
    loopPlay: $("loopPlay"),
    loopStop: $("loopStop"),
    loopClear: $("loopClear"),
    loopChan: $("loopChan"),
    loopStatus: $("loopStatus"),
    loopTracks: $("loopTracks"),
    loopTracksInner: $("loopTracksInner"),
    loopHead: $("loopHead"),
    loopChanPrev: $("loopChanPrev"),
    loopChanNext: $("loopChanNext"),
    loopMute: $("loopMute"),
    loopMetro: $("loopMetro"),
    loopBpm: $("loopBpm"),
    loopBpmDown: $("loopBpmDown"),
    loopBpmUp: $("loopBpmUp"),
    sigReset: $("sigReset"),
    sigAllNotesOff: $("sigAllNotesOff"),
    sigAllSoundOff: $("sigAllSoundOff"),
    sigResetCtl: $("sigResetCtl"),
    sigSustainOff: $("sigSustainOff"),
    gainBindValue: $("gainBindValue"),
    gainBindBtn: $("gainBindBtn"),
    gainBindClear: $("gainBindClear"),
    gainBindRow: $("gainBindRow"),
    nextBindValue: $("nextBindValue"),
    nextBindBtn: $("nextBindBtn"),
    nextBindClear: $("nextBindClear"),
    prevBindValue: $("prevBindValue"),
    prevBindBtn: $("prevBindBtn"),
    prevBindClear: $("prevBindClear"),
    // settings page
    channelSelect: $("channelSelect"),
    fonts: $("fonts"),
    fontPath: $("fontPath"),
    loadFont: $("loadFont"),
    testNote: $("testNote"),
    reset: $("reset"),
    refresh: $("refresh"),
  };

  const CHAN_KEY = "audiopi.channel";
  let ws = null;
  let reconnectDelay = 1000;
  let synth = null;
  let selectedChan = Math.max(0, Number(localStorage.getItem(CHAN_KEY) || "0") || 0);
  let gainDragging = false;
  let fxDialogFor = null;
  let bindDialogTarget = null;

  function setStatus(text, ok) {
    if (!el.status) return;
    el.status.className = "status-dot " + (ok ? "on" : "off");
    el.status.title = text;
    el.status.setAttribute("aria-label", text);
  }

  function showError(text) {
    if (!el.error) return;
    if (!text) {
      el.error.hidden = true;
      return;
    }
    el.error.hidden = false;
    el.error.textContent = text;
  }

  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  }

  function connect() {
    setStatus("подключение…", false);
    ws = new WebSocket(WS_URL);

    ws.onopen = () => {
      reconnectDelay = 1000;
      setStatus("подключено", true);
      showError(null);
      send({ type: "refresh" });
      if (typeof sendChainOrder === "function") sendChainOrder();
      if (typeof sendZones === "function") sendZones();
    };

    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch (e) {
        return;
      }
      if (msg.type === "state" && msg.state) {
        synth = msg.state;
        render();
      } else if (msg.type === "note") {
        setKeyLit(msg.key, !!msg.on);
        if (msg.on) showMidiSignal(noteName(msg.key));
      } else if (msg.type === "level") {
        setLevel(msg.l, msg.r);
      } else if (msg.type === "param") {
        applyParamMessage(msg.setting, msg.value);
      } else if (msg.type === "loop_pos") {
        moveLoopHead(msg.pos, msg.len);
      } else if (msg.type === "beat") {
        flashMetro();
      } else if (msg.type === "cc") {
        showMidiSignal(`CC ${msg.ctrl}: ${msg.value}`);
      } else if (msg.type === "error") {
        showError(msg.message || "ошибка");
      }
    };

    ws.onclose = () => {
      setStatus("нет соединения", false);
      setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 10000);
    };

    ws.onerror = () => {
      try {
        ws.close();
      } catch (e) {
        /* ignore */
      }
    };
  }

  function fontName(f) {
    const base = String(f.path || "").split("/").pop() || "шрифт " + f.id;
    return base.replace(/\.(sf2|sf3)$/i, "");
  }

  function render() {
    if (!synth) return;
    if (el.presetSelect) renderPresetSelect();
    if (el.channelSelect) renderChannelSelect();
    if (el.gain) renderGain();
    if (el.fxChain) renderFxButtons();
    if (el.fonts) renderFonts();
    renderFxDialog();
    renderBindDialog();
    renderBindRows();
    if (el.zoneStrip) renderZones();
    renderLooper();
  }

  function renderBindRows() {
    const rows = [
      ["param:gain", el.gainBindValue],
      ["act:preset_next", el.nextBindValue],
      ["act:preset_prev", el.prevBindValue],
    ];
    for (const [target, v] of rows) {
      if (!v) continue;
      if (synth.learning === target) v.textContent = "…";
      else {
        const b = (synth.bindings || {})[target];
        v.textContent = b ? fmtBinding(b) : "—";
      }
    }
  }

  function renderChannelSelect() {
    const channels = synth.channels || [];
    if (channels.length && !channels.some((c) => c.chan === selectedChan)) selectedChan = channels[0].chan;
    el.channelSelect.textContent = "";
    for (const ch of channels) {
      const opt = document.createElement("option");
      opt.value = String(ch.chan);
      opt.textContent = `Ch ${ch.chan + 1} — ${ch.preset}`;
      el.channelSelect.append(opt);
    }
    el.channelSelect.value = String(selectedChan);
  }

  function renderPresetSelect() {
    const channels = synth.channels || [];
    const current = channels.find((c) => c.chan === selectedChan);
    const presets = synth.presets || [];
    el.presetSelect.textContent = "";
    const banks = new Map();
    for (const p of presets) {
      if (!banks.has(p.bank)) banks.set(p.bank, []);
      banks.get(p.bank).push(p);
    }
    for (const bank of [...banks.keys()].sort((a, b) => a - b)) {
      const group = document.createElement("optgroup");
      group.label = bank === 0 ? "Банк 0 — мелодические" : bank === 128 ? "Банк 128 — ударные" : "Банк " + bank;
      for (const p of banks.get(bank)) {
        const opt = document.createElement("option");
        opt.value = `${p.font}:${p.bank}:${p.prog}`;
        opt.textContent = `${String(p.prog).padStart(3, "0")} — ${p.name}`;
        group.append(opt);
      }
      el.presetSelect.append(group);
    }
    const match = current ? presets.find((p) => p.name === current.preset) : null;
    if (match) el.presetSelect.value = `${match.font}:${match.bank}:${match.prog}`;
  }

  function renderGain() {
    const gain = typeof synth.gain === "number" ? synth.gain : 0.5;
    if (!gainDragging) {
      el.gain.value = String(gain);
      el.gainValue.textContent = gain.toFixed(2);
    }
  }

  function setLevel(l, r) {
    // сервер шлёт sqrt(peak/32768) — возводим в квадрат, чтобы шкала была
    // линейной по амплитуде: «краснота» = реальный клиппинг
    const norm = (v) => Math.max(0, Math.min(1, Number(v) || 0)) ** 2;
    if (el.vuL) el.vuL.style.height = norm(l) * 100 + "%";
    if (el.vuR) el.vuR.style.height = norm(r) * 100 + "%";
  }

  // small text badges above the keyboard: every received note and CC signal, right-aligned
  function showMidiSignal(text) {
    if (!el.midiSignals) return;
    const badge = document.createElement("span");
    badge.className = "midi-signal";
    badge.textContent = text;
    el.midiSignals.append(badge);
    while (el.midiSignals.children.length > 8) el.midiSignals.firstElementChild.remove();
    setTimeout(() => {
      badge.classList.add("fade");
      setTimeout(() => badge.remove(), 350);
    }, 2200);
  }

  // light-weight param update pushed by the server for knob (CC) bindings
  function applyParamMessage(setting, value) {
    if (!synth || typeof value !== "number") return;
    if (setting === "gain") {
      synth.gain = value;
      renderGain();
      return;
    }
    const path = String(setting).startsWith("synth.") ? String(setting).slice(6) : String(setting);
    const parts = path.split(".");
    let obj = synth.settings;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!obj) return;
      obj = obj[parts[i]];
    }
    if (!obj) return;
    const key = parts[parts.length - 1].replace(/-/g, "_");
    obj[key] = value;
    renderFxDialog();
    renderFxButtons();
  }

  // ---- effects: icon buttons + parameter dialog ----
  const FX_DEFS = {
    reverb: {
      title: "Реверберация",
      params: [
        { key: "room_size", setting: "synth.reverb.room-size", label: "Размер комнаты", min: 0, max: 1.2, step: 0.01 },
        { key: "damp", setting: "synth.reverb.damp", label: "Демпфирование", min: 0, max: 1, step: 0.01 },
        { key: "width", setting: "synth.reverb.width", label: "Ширина стерео", min: 0, max: 100, step: 1 },
        { key: "level", setting: "synth.reverb.level", label: "Уровень", min: 0, max: 1, step: 0.01 },
      ],
    },
    chorus: {
      title: "Хорус",
      params: [
        { key: "voices", setting: "synth.chorus.voices", label: "Голоса", min: 0, max: 8, step: 1 },
        { key: "speed", setting: "synth.chorus.speed", label: "Скорость, Гц", min: 0.1, max: 5, step: 0.05 },
        { key: "depth", setting: "synth.chorus.depth", label: "Глубина, мс", min: 0, max: 21, step: 0.5 },
        { key: "level", setting: "synth.chorus.level", label: "Уровень", min: 0, max: 10, step: 0.1 },
      ],
    },
    delay: {
      title: "Задержка (эхо)",
      params: [
        { key: "time_ms", setting: "delay.time_ms", label: "Задержка, мс", min: 20, max: 1200, step: 10 },
        { key: "feedback", setting: "delay.feedback", label: "Обратная связь", min: 0, max: 0.9, step: 0.01 },
        { key: "mix", setting: "delay.mix", label: "Микс", min: 0, max: 1, step: 0.01 },
      ],
    },
    overdrive: {
      title: "Овердрайв",
      params: [
        { key: "drive", setting: "overdrive.drive", label: "Драйв", min: 0, max: 1, step: 0.01 },
        { key: "level", setting: "overdrive.level", label: "Уровень", min: 0, max: 1, step: 0.01 },
      ],
    },
    amp: {
      title: "Усилитель",
      params: [
        { key: "gain", setting: "amp.gain", label: "Гейн", min: 0, max: 1, step: 0.01 },
        { key: "tone", setting: "amp.tone", label: "Тембр", min: 0, max: 1, step: 0.01 },
        { key: "level", setting: "amp.level", label: "Уровень", min: 0, max: 1, step: 0.01 },
      ],
    },
    cabinet: {
      title: "Кабинет",
      params: [
        { key: "body", setting: "cabinet.body", label: "Низы", min: 0, max: 1, step: 0.01 },
        { key: "presence", setting: "cabinet.presence", label: "Яркость", min: 0, max: 1, step: 0.01 },
      ],
    },
    wah: {
      title: "Авто-вау",
      params: [
        { key: "sens", setting: "wah.sens", label: "Чувствительность", min: 0, max: 1, step: 0.01 },
        { key: "resonance", setting: "wah.resonance", label: "Резонанс", min: 0, max: 1, step: 0.01 },
      ],
    },
    filter: {
      title: "Фильтр",
      params: [
        { key: "cutoff", setting: "filter.cutoff", label: "Срез, Гц", min: 100, max: 8000, step: 50 },
        { key: "resonance", setting: "filter.resonance", label: "Резонанс", min: 0, max: 1, step: 0.01 },
      ],
    },
    eq: {
      title: "Эквалайзер",
      params: [
        { key: "low", setting: "eq.low", label: "Низы", min: 0, max: 2, step: 0.01 },
        { key: "mid", setting: "eq.mid", label: "Середина", min: 0, max: 2, step: 0.01 },
        { key: "high", setting: "eq.high", label: "Верха", min: 0, max: 2, step: 0.01 },
      ],
    },
    compressor: {
      title: "Компрессор",
      params: [
        { key: "threshold", setting: "compressor.threshold", label: "Порог", min: 0, max: 1, step: 0.01 },
        { key: "ratio", setting: "compressor.ratio", label: "Сжатие", min: 1, max: 10, step: 0.1 },
        { key: "makeup", setting: "compressor.makeup", label: "Компенсация", min: 0, max: 1, step: 0.01 },
      ],
    },
    limiter: {
      title: "Лимитер",
      params: [
        { key: "threshold", setting: "limiter.threshold", label: "Порог", min: 0, max: 1, step: 0.01 },
        { key: "release", setting: "limiter.release", label: "Восстановление, с", min: 0.01, max: 1, step: 0.01 },
        { key: "makeup", setting: "limiter.makeup", label: "Компенсация", min: 0, max: 1, step: 0.01 },
      ],
    },
    flanger: {
      title: "Фленджер",
      params: [
        { key: "rate", setting: "flanger.rate", label: "Скорость, Гц", min: 0.05, max: 2, step: 0.01 },
        { key: "depth", setting: "flanger.depth", label: "Глубина", min: 0, max: 1, step: 0.01 },
        { key: "feedback", setting: "flanger.feedback", label: "Обратная связь", min: 0, max: 0.9, step: 0.01 },
      ],
    },
    phaser: {
      title: "Фейзер",
      params: [
        { key: "rate", setting: "phaser.rate", label: "Скорость, Гц", min: 0.05, max: 2, step: 0.01 },
        { key: "depth", setting: "phaser.depth", label: "Глубина", min: 0, max: 1, step: 0.01 },
        { key: "feedback", setting: "phaser.feedback", label: "Обратная связь", min: 0, max: 0.9, step: 0.01 },
      ],
    },
    tremolo: {
      title: "Тремоло",
      params: [
        { key: "rate", setting: "tremolo.rate", label: "Скорость, Гц", min: 0.1, max: 12, step: 0.1 },
        { key: "depth", setting: "tremolo.depth", label: "Глубина", min: 0, max: 1, step: 0.01 },
      ],
    },
    ringmod: {
      title: "Кольцевой модулятор",
      params: [
        { key: "freq", setting: "ringmod.freq", label: "Частота, Гц", min: 20, max: 2000, step: 10 },
        { key: "mix", setting: "ringmod.mix", label: "Микс", min: 0, max: 1, step: 0.01 },
      ],
    },
    bitcrush: {
      title: "Биткрашер",
      params: [
        { key: "bits", setting: "bitcrush.bits", label: "Биты", min: 2, max: 16, step: 1 },
        { key: "downsample", setting: "bitcrush.downsample", label: "Прореживание", min: 1, max: 32, step: 1 },
        { key: "mix", setting: "bitcrush.mix", label: "Микс", min: 0, max: 1, step: 0.01 },
      ],
    },
  };

  function fxState(name) {
    return (synth && synth.settings && synth.settings[name]) || { active: false };
  }

  function renderFxButtons() {
    for (const btn of document.querySelectorAll(".fx-btn[data-effect]")) {
      btn.classList.toggle("active", !!fxState(btn.dataset.effect).active);
    }
  }

  // ---- педали: библиотека, цепочка, добавление/удаление ----
  const FX_ORDER = [
    "reverb", "chorus", "delay",
    "overdrive", "amp", "cabinet", "wah", "filter", "eq",
    "compressor", "limiter", "flanger", "phaser", "tremolo", "ringmod", "bitcrush",
  ];
  const FX_NAMES = {
    reverb: "Реверберация",
    chorus: "Хорус",
    delay: "Задержка (эхо)",
    overdrive: "Овердрайв",
    amp: "Усилитель",
    cabinet: "Кабинет",
    wah: "Авто-вау",
    filter: "Фильтр",
    eq: "Эквалайзер",
    compressor: "Компрессор",
    limiter: "Лимитер",
    flanger: "Фленджер",
    phaser: "Фейзер",
    tremolo: "Тремоло",
    ringmod: "Кольцевой модулятор",
    bitcrush: "Биткрашер",
  };
  const FX_SOURCE = {
    reverb: "FluidSynth · reverb",
    chorus: "FluidSynth · chorus",
    delay: "мост · эхо",
    overdrive: "DSP · драйв",
    amp: "DSP · усилитель",
    cabinet: "DSP · кабинет",
    wah: "DSP · авто-вау",
    filter: "DSP · фильтр",
    eq: "DSP · эквалайзер",
    compressor: "DSP · компрессор",
    limiter: "DSP · лимитер",
    flanger: "DSP · фленджер",
    phaser: "DSP · фейзер",
    tremolo: "DSP · тремоло",
    ringmod: "DSP · кольцевой мод.",
    bitcrush: "DSP · биткрашер",
  };
  const PEDAL_DEFS = {
    reverb: {
      label: "REVERB", gid: "pedRev", top: "#2e9be0", bot: "#0d3c61", body: "#09283f",
      strip: "#0b2a42", ledStroke: "#08131c", text: "#eaf6ff", kfill: "#0e1d2b", kstroke: "#dff1ff",
      knobs: [[36, 78, 36, 69], [60, 78, 66, 70], [84, 78, 78, 70]],
    },
    chorus: {
      label: "CHORUS", gid: "pedCho", top: "#a55eea", bot: "#4b2d73", body: "#2a1742",
      strip: "#2a1742", ledStroke: "#140b20", text: "#f4ecff", kfill: "#1b1029", kstroke: "#e3d4ff",
      knobs: [[36, 78, 42, 70], [60, 78, 54, 70], [84, 78, 84, 69]],
    },
    delay: {
      label: "DELAY", gid: "pedDelay", top: "#f0932b", bot: "#8e4a0b", body: "#4a2606",
      strip: "#4a2606", ledStroke: "#231203", text: "#fff3e0", kfill: "#2b1806", kstroke: "#ffd9a8",
      knobs: [[36, 78, 36, 69], [60, 78, 66, 70], [84, 78, 78, 70]],
    },
    overdrive: {
      label: "DRIVE", gid: "pedOd", top: "#e05b4a", bot: "#6b1f16", body: "#3d110c",
      strip: "#3d110c", ledStroke: "#200805", text: "#ffece8", kfill: "#2a0d09", kstroke: "#ffc4b8",
    },
    amp: {
      label: "AMP", gid: "pedAmp", top: "#caa24a", bot: "#5c4412", body: "#3a2a08",
      strip: "#3a2a08", ledStroke: "#1d1403", text: "#fff6dc", kfill: "#261a05", kstroke: "#ffe9b0",
    },
    cabinet: {
      label: "CAB", gid: "pedCab", top: "#8d6a4a", bot: "#3a2517", body: "#24160d",
      strip: "#24160d", ledStroke: "#140b05", text: "#f6e7d7", kfill: "#1c1109", kstroke: "#e8cbb0",
    },
    wah: {
      label: "WAH", gid: "pedWah", top: "#e8c547", bot: "#7a5c08", body: "#4a3805",
      strip: "#4a3805", ledStroke: "#241b02", text: "#fff9dc", kfill: "#2c2103", kstroke: "#fff2b0",
    },
    filter: {
      label: "FILTER", gid: "pedFlt", top: "#6b8fb5", bot: "#22384f", body: "#162433",
      strip: "#162433", ledStroke: "#0a1118", text: "#eaf4ff", kfill: "#0f1822", kstroke: "#cfe2f5",
    },
    eq: {
      label: "EQ", gid: "pedEq", top: "#5c8a7a", bot: "#1e3b32", body: "#12261f",
      strip: "#12261f", ledStroke: "#07120e", text: "#e8fff7", kfill: "#0c1a15", kstroke: "#cdeadd",
    },
    compressor: {
      label: "COMP", gid: "pedComp", top: "#3aa6a6", bot: "#114444", body: "#0a2a2a",
      strip: "#0a2a2a", ledStroke: "#041414", text: "#e6ffff", kfill: "#061a1a", kstroke: "#aeeaea",
    },
    limiter: {
      label: "LIMIT", gid: "pedLim", top: "#9aa7b8", bot: "#2b3644", body: "#1b232e",
      strip: "#1b232e", ledStroke: "#0b1117", text: "#f0f5fb", kfill: "#141a22", kstroke: "#dbe6f2",
    },
    flanger: {
      label: "FLANGER", gid: "pedFlg", top: "#c85bbf", bot: "#5a1f57", body: "#3a1438",
      strip: "#3a1438", ledStroke: "#1c0a1b", text: "#ffe9fd", kfill: "#260d24", kstroke: "#f3c9ef",
    },
    phaser: {
      label: "PHASER", gid: "pedPh", top: "#8cc63f", bot: "#2f5b12", body: "#1e3a0a",
      strip: "#1e3a0a", ledStroke: "#0e1c04", text: "#f2ffe0", kfill: "#122408", kstroke: "#dcf5b0",
    },
    tremolo: {
      label: "TREMOLO", gid: "pedTrm", top: "#4fb8e8", bot: "#134a63", body: "#0a2c3b",
      strip: "#0a2c3b", ledStroke: "#04141c", text: "#e8f8ff", kfill: "#061a22", kstroke: "#c4ecff",
    },
    ringmod: {
      label: "RING", gid: "pedRing", top: "#e85fa8", bot: "#6b1d44", body: "#42112a",
      strip: "#42112a", ledStroke: "#1f0814", text: "#ffe8f4", kfill: "#2a0b1b", kstroke: "#ffc9e3",
    },
    bitcrush: {
      label: "CRUSH", gid: "pedCrush", top: "#7d8c4a", bot: "#2e3512", body: "#1c2109",
      strip: "#1c2109", ledStroke: "#0d1004", text: "#f3f8da", kfill: "#111506", kstroke: "#dbe6a8",
    },
  };
  const PEDAL_KNOBS_DEFAULT = [[36, 78, 36, 69], [60, 78, 66, 70], [84, 78, 78, 70]];

  function pedalSvg(name, cls) {
    const d = PEDAL_DEFS[name];
    if (!d) return "";
    const knobs = (d.knobs || PEDAL_KNOBS_DEFAULT)
      .map(([cx, cy, x2, y2]) =>
        `<circle cx="${cx}" cy="${cy}" r="12" fill="${d.kfill}" stroke="${d.kstroke}" stroke-width="2"/>` +
        `<line x1="${cx}" y1="${cy}" x2="${x2}" y2="${y2}" stroke="${d.kstroke}" stroke-width="2" stroke-linecap="round"/>`
      )
      .join("");
    return `<svg class="${cls || "pedal"}" viewBox="0 0 120 160" aria-hidden="true">
      <defs><linearGradient id="${d.gid}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="${d.top}"/><stop offset="1" stop-color="${d.bot}"/>
      </linearGradient></defs>
      <rect x="8" y="8" width="104" height="144" rx="14" fill="url(#${d.gid})" stroke="${d.body}" stroke-width="3"/>
      <rect x="18" y="18" width="84" height="26" rx="6" fill="${d.strip}" opacity="0.6"/>
      <circle class="pedal-led" cx="28" cy="31" r="5" stroke="${d.ledStroke}" stroke-width="1.5"/>
      <text x="64" y="36" text-anchor="middle" fill="${d.text}" font-size="12" font-family="sans-serif" letter-spacing="1">${d.label}</text>
      ${knobs}
      <circle class="pedal-switch" cx="60" cy="126" r="15" fill="#c7d0db" stroke="#4d5966" stroke-width="3"/>
      <circle class="pedal-switch" cx="60" cy="126" r="6" fill="#8b96a3"/>
    </svg>`;
  }

  const CHAIN_KEY = "audiopi.fxchain";
  function loadChain() {
    try {
      const raw = JSON.parse(localStorage.getItem(CHAIN_KEY) || "null");
      if (Array.isArray(raw)) return raw.filter((n) => FX_ORDER.includes(n));
    } catch (e) {
      /* ignore */
    }
    return ["reverb", "chorus", "delay"];
  }
  function saveChain() {
    localStorage.setItem(CHAIN_KEY, JSON.stringify(fxChain));
    sendChainOrder();
  }

  // порядок обработки в мосту (reverb/chorus живут в FluidSynth и всегда до моста)
  function sendChainOrder() {
    const order = fxChain.filter((n) => n !== "reverb" && n !== "chorus");
    if (order.length) send({ type: "chain", order });
  }
  let fxChain = loadChain();

  function makeFxWire(flip) {
    const w = document.createElement("span");
    w.className = "fx-wire";
    const d = flip ? "M2 18 C 12 32, 32 4, 42 18" : "M2 18 C 12 4, 32 32, 42 18";
    w.innerHTML = `<svg viewBox="0 0 44 36" aria-hidden="true"><path d="${d}"/></svg>`;
    return w;
  }

  function makeFxJack(text) {
    const j = document.createElement("span");
    j.className = "fx-jack";
    j.textContent = text;
    return j;
  }

  function moveInChain(from, to) {
    if (!fxChain.includes(from) || !fxChain.includes(to) || from === to) return;
    fxChain = fxChain.filter((n) => n !== from);
    const ti = fxChain.indexOf(to);
    fxChain.splice(ti, 0, from);
    saveChain();
    renderFxChain();
  }

  function shiftInChain(name, delta) {
    const i = fxChain.indexOf(name);
    if (i < 0) return;
    const j = i + delta;
    if (j < 0 || j >= fxChain.length) return;
    [fxChain[i], fxChain[j]] = [fxChain[j], fxChain[i]];
    saveChain();
    renderFxChain();
  }

  function makePedalButton(name) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "fx-btn";
    btn.id = "fx" + name.charAt(0).toUpperCase() + name.slice(1);
    btn.dataset.effect = name;
    btn.draggable = true;
    btn.title = `${FX_NAMES[name]} — клик: вкл/выкл, кнопка на педали: настройки, перетащить: порядок`;
    btn.setAttribute("aria-label", FX_NAMES[name]);
    btn.innerHTML = pedalSvg(name);
    btn.addEventListener("dragstart", (ev) => {
      ev.dataTransfer.setData("text/plain", name);
      ev.dataTransfer.effectAllowed = "move";
      btn.classList.add("dragging");
    });
    btn.addEventListener("dragend", () => btn.classList.remove("dragging"));
    btn.addEventListener("dragover", (ev) => {
      ev.preventDefault();
      ev.dataTransfer.dropEffect = "move";
    });
    btn.addEventListener("drop", (ev) => {
      ev.preventDefault();
      const from = ev.dataTransfer.getData("text/plain");
      if (from && from !== name) moveInChain(from, name);
    });
    btn.addEventListener("click", (ev) => {
      if (ev.target && ev.target.closest && ev.target.closest(".pedal-switch")) {
        openFxDialog(name);
        return;
      }
      const next = !fxState(name).active;
      const settingName =
        name === "delay" ? "delay.active"
        : name === "reverb" || name === "chorus" ? `synth.${name}.active`
        : `${name}.active`;
      send({ type: "set", name: settingName, value: next ? "1" : "0" });
    });
    return btn;
  }

  function renderFxChain() {
    const chain = el.fxChain;
    if (!chain) return;
    chain.textContent = "";
    chain.append(makeFxJack("IN"));
    fxChain.forEach((name, i) => {
      chain.append(makeFxWire(i % 2 === 0));
      chain.append(makePedalButton(name));
    });
    chain.append(makeFxWire(fxChain.length % 2 === 0));
    chain.append(makeFxJack("OUT"));
    const add = document.createElement("button");
    add.type = "button";
    add.id = "fxAddBtn";
    add.className = "fx-add-btn";
    add.title = "Библиотека педалей";
    add.textContent = "+";
    add.addEventListener("click", openFxLibrary);
    chain.append(add);
    renderFxButtons();
  }

  function openFxLibrary() {
    if (!el.fxLibrary) return;
    renderFxLibrary();
    el.fxLibrary.showModal();
  }

  function renderFxLibrary() {
    if (!el.fxLibraryBody) return;
    el.fxLibraryBody.textContent = "";
    for (const name of FX_ORDER) {
      const inChain = fxChain.includes(name);
      const row = document.createElement("div");
      row.className = "fx-lib-item";
      const pic = document.createElement("div");
      pic.className = "fx-lib-pic" + (inChain ? " in-chain" : "");
      pic.innerHTML = pedalSvg(name, "pedal-mini");
      const info = document.createElement("div");
      info.className = "fx-lib-info";
      const nm = document.createElement("div");
      nm.className = "fx-lib-name";
      nm.textContent = (PEDAL_DEFS[name] && PEDAL_DEFS[name].label) || FX_NAMES[name];
      const src = document.createElement("div");
      src.className = "fx-lib-src";
      src.textContent = FX_SOURCE[name];
      info.append(nm, src);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = inChain ? "Убрать" : "Добавить";
      btn.addEventListener("click", () => {
        if (inChain) removeFromChain(name);
        else addToChain(name);
        renderFxLibrary();
      });
      row.append(pic, info, btn);
      el.fxLibraryBody.append(row);
    }
  }

  function addToChain(name) {
    if (!fxChain.includes(name)) {
      fxChain.push(name);
      saveChain();
      renderFxChain();
    }
  }

  function removeFromChain(name) {
    fxChain = fxChain.filter((n) => n !== name);
    saveChain();
    renderFxChain();
    const settingName = name === "delay" ? "delay.active" : `synth.${name}.active`;
    send({ type: "set", name: settingName, value: "0" });
    // снимаем MIDI-бинды педали (кнопка эффекта + все его параметры)
    send({ type: "unbind", target: "fx:" + name });
    const def = FX_DEFS[name];
    if (def) {
      for (const p of def.params) {
        send({ type: "unbind", target: "param:" + p.setting });
      }
    }
  }

  // ---- пресеты эффектов (localStorage + применение на сервере одним сообщением) ----
  const PRESETS_KEY = "audiopi.fxpresets";
  let fxPresets = loadFxPresets();

  function loadFxPresets() {
    try {
      const raw = JSON.parse(localStorage.getItem(PRESETS_KEY) || "[]");
      if (Array.isArray(raw)) return raw.filter((p) => p && typeof p.name === "string");
    } catch (e) {
      /* ignore */
    }
    return [];
  }

  function saveFxPresets() {
    localStorage.setItem(PRESETS_KEY, JSON.stringify(fxPresets));
  }

  function renderFxPresetSelect() {
    const sel = el.fxPresetSelect;
    if (!sel) return;
    const cur = sel.value;
    sel.textContent = "";
    const none = document.createElement("option");
    none.value = "";
    none.textContent = "— пресет —";
    sel.append(none);
    for (const p of fxPresets) {
      const o = document.createElement("option");
      o.value = p.name;
      o.textContent = p.name;
      sel.append(o);
    }
    sel.value = fxPresets.some((p) => p.name === cur) ? cur : "";
  }

  function snapshotFxPreset() {
    const fx = {};
    for (const name of FX_ORDER) {
      const st = (synth && synth.settings && synth.settings[name]) || null;
      if (!st) continue;
      const copy = { active: !!st.active };
      for (const k of Object.keys(st)) {
        if (k !== "active" && typeof st[k] === "number") copy[k] = st[k];
      }
      fx[name] = copy;
    }
    return {
      chain: fxChain.slice(),
      fx,
      reverb: !!(synth && synth.settings && synth.settings.reverb && synth.settings.reverb.active),
      chorus: !!(synth && synth.settings && synth.settings.chorus && synth.settings.chorus.active),
    };
  }

  function saveFxPreset() {
    if (!synth) return;
    const defName = "Пресет " + (fxPresets.length + 1);
    const name = window.prompt("Название пресета эффектов:", defName);
    if (!name) return;
    const snap = snapshotFxPreset();
    const preset = Object.assign({ name: name.trim() || defName }, snap);
    const idx = fxPresets.findIndex((p) => p.name === preset.name);
    if (idx >= 0) fxPresets[idx] = preset;
    else fxPresets.push(preset);
    saveFxPresets();
    renderFxPresetSelect();
    if (el.fxPresetSelect) el.fxPresetSelect.value = preset.name;
  }

  function applyFxPreset(name) {
    const p = fxPresets.find((x) => x.name === name);
    if (!p) return;
    fxChain = (p.chain || ["reverb", "chorus", "delay"]).filter((n) => FX_ORDER.includes(n));
    saveChain();
    renderFxChain();
    const fx = {};
    for (const [k, v] of Object.entries(p.fx || {})) {
      if (k === "reverb" || k === "chorus" || k === "delay") continue;
      fx[k] = v;
    }
    send({
      type: "fx_preset",
      fx,
      delay: (p.fx && p.fx.delay) || undefined,
      reverb: !!p.reverb,
      chorus: !!p.chorus,
      chain: fxChain.filter((n) => n !== "reverb" && n !== "chorus"),
    });
  }

  if (el.fxPresetSave) el.fxPresetSave.addEventListener("click", saveFxPreset);
  if (el.fxPresetDelete) {
    el.fxPresetDelete.addEventListener("click", () => {
      const name = el.fxPresetSelect ? el.fxPresetSelect.value : "";
      if (!name) return;
      fxPresets = fxPresets.filter((p) => p.name !== name);
      saveFxPresets();
      renderFxPresetSelect();
    });
  }
  if (el.fxPresetSelect) {
    el.fxPresetSelect.addEventListener("change", () => {
      if (el.fxPresetSelect.value) applyFxPreset(el.fxPresetSelect.value);
    });
  }

  // ---- аккордеон панелей «Эффекты» / «Лупер» ----
  const accPanels = [...document.querySelectorAll(".acc-panel")];
  function setAccordion(openName) {
    for (const p of accPanels) p.classList.toggle("collapsed", p.dataset.acc !== openName);
    localStorage.setItem("audiopi.acc", openName);
  }
  for (const p of accPanels) {
    const head = p.querySelector(".acc-head");
    if (!head) continue;
    head.addEventListener("click", (ev) => {
      if (ev.target.closest && ev.target.closest("select,button,a,input,.midi-signals,.fx-presets,.looper-tools")) return;
      if (p.classList.contains("collapsed")) setAccordion(p.dataset.acc);
    });
  }
  {
    const savedAcc = localStorage.getItem("audiopi.acc");
    if (savedAcc && accPanels.some((p) => p.dataset.acc === savedAcc)) setAccordion(savedAcc);
  }

  // ---- MIDI-лупер ----
  function loopCmd(cmd, value) {
    const msg = { type: "looper", cmd };
    if (value !== undefined) msg.value = value;
    send(msg);
  }

  // универсальный диалог бинда «одна цель» (для лупера и т.п.)
  function openBindDialog(title, target) {
    if (!el.fxDialog) return;
    bindDialogTarget = target;
    fxDialogFor = null;
    el.fxDialogTitle.textContent = title;
    el.fxDialogBody.textContent = "";
    const box = document.createElement("div");
    box.className = "fx-bind";
    const row = document.createElement("div");
    row.className = "fx-bind-row";
    const val = document.createElement("span");
    val.className = "fx-bind-value";
    val.id = "genBindValue";
    val.textContent = "не назначена";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "gear-btn";
    btn.textContent = "⚙";
    btn.title = "Назначить MIDI-кнопку";
    btn.addEventListener("click", () => send({ type: "learn", target }));
    const clr = document.createElement("button");
    clr.type = "button";
    clr.className = "gear-btn fx-remove-btn";
    clr.textContent = "×";
    clr.title = "Снять привязку";
    clr.addEventListener("click", () => send({ type: "unbind", target }));
    row.append(val, btn, clr);
    const hint = document.createElement("div");
    hint.className = "hint";
    hint.id = "genBindHint";
    hint.hidden = true;
    hint.textContent = "Нажми кнопку или клавишу на MIDI-клавиатуре…";
    box.append(row, hint);
    el.fxDialogBody.append(box);
    el.fxDialog.showModal();
    renderBindDialog();
  }

  function renderBindDialog() {
    if (!bindDialogTarget || !el.fxDialog || !el.fxDialog.open) return;
    const val = el.fxDialogBody.querySelector("#genBindValue");
    const hint = el.fxDialogBody.querySelector("#genBindHint");
    if (!val) return;
    const learning = synth && synth.learning === bindDialogTarget;
    const b = synth && synth.bindings ? synth.bindings[bindDialogTarget] : null;
    val.textContent = learning ? "ожидание кнопки…" : b ? fmtBinding(b) : "не назначена";
    if (hint) hint.hidden = !learning;
  }

  function initLooper() {
    if (el.loopChan) {
      for (let c = 0; c < 16; c++) {
        const o = document.createElement("option");
        o.value = String(c);
        o.textContent = "Ch " + (c + 1);
        el.loopChan.append(o);
      }
      el.loopChan.addEventListener("change", () => loopCmd("chan", Number(el.loopChan.value)));
    }
    const btnBind = (btn, cmd, title, target) => {
      if (!btn) return;
      let timer = null;
      btn.addEventListener("click", () => {
        if (timer) return;
        timer = setTimeout(() => {
          timer = null;
          loopCmd(cmd);
        }, 240);
      });
      btn.addEventListener("dblclick", () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        openBindDialog(title, target);
      });
    };
    btnBind(el.loopRec, "record", "Лупер: запись", "loop:record");
    btnBind(el.loopPlay, "play", "Лупер: играть/стоп", "loop:play");
    btnBind(el.loopStop, "stop", "Лупер: стоп", "loop:stop");
    btnBind(el.loopClear, "clear", "Лупер: очистить", "loop:clear");
    if (el.loopMetro) {
      btnBind(el.loopMetro, "metronome", "Метроном вкл/выкл", "loop:metronome");
    }
    if (el.loopBpmDown) btnBind(el.loopBpmDown, "bpm_down", "Темп −5", "loop:bpm_down");
    if (el.loopBpmUp) btnBind(el.loopBpmUp, "bpm_up", "Темп +5", "loop:bpm_up");
    if (el.loopChanPrev) btnBind(el.loopChanPrev, "chan_prev", "Канал лупера −", "loop:chan_prev");
    if (el.loopChanNext) btnBind(el.loopChanNext, "chan_next", "Канал лупера +", "loop:chan_next");
    if (el.loopMute) btnBind(el.loopMute, "mute", "Мьют дорожки канала", "loop:mute");
    if (el.loopBpm) {
      el.loopBpm.addEventListener("change", () => {
        const v = Number(el.loopBpm.value);
        if (Number.isFinite(v)) loopCmd("bpm", Math.max(30, Math.min(300, Math.round(v))));
      });
    }
  }

  function flashMetro() {
    if (!el.loopMetro) return;
    el.loopMetro.classList.add("flash");
    clearTimeout(el.loopMetro._fl);
    el.loopMetro._fl = setTimeout(() => el.loopMetro.classList.remove("flash"), 90);
  }

  function moveLoopHead(pos, len) {
    if (!el.loopHead || !len) return;
    const pct = Math.max(0, Math.min(100, ((pos % len) / len) * 100));
    el.loopHead.style.display = "";
    el.loopHead.style.left = pct + "%";
  }

  function drawLane(cv, track, length) {
    const w = cv.clientWidth || 300;
    const h = cv.clientHeight || 44;
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
    const ctx = cv.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.strokeStyle = "rgba(255,255,255,0.06)";
    ctx.lineWidth = 1;
    for (let i = 1; i < 8; i++) {
      const x = (w * i) / 8;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
    const notes = track.notes || [];
    if (!notes.length || !length) return;
    let minKey = 127;
    let maxKey = 0;
    for (const n of notes) {
      if (n.key < minKey) minKey = n.key;
      if (n.key > maxKey) maxKey = n.key;
    }
    const span = Math.max(12, maxKey - minKey + 1);
    const band = h / span;
    const isCurrent = synth && synth.looper && track.chan === synth.looper.chan;
    ctx.fillStyle = track.muted ? "#5b6675" : isCurrent ? "#4aa8ff" : "#7dffa1";
    for (const n of notes) {
      const x = (n.start_ms / length) * w;
      const bw = Math.max(4, (n.dur_ms / length) * w);
      const bh = Math.max(4, band * 0.65);
      const y = h - (n.key - minKey + 1) * band + (band - bh) / 2;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, y, Math.min(bw, w - x), bh, Math.min(3, bh / 2));
      else ctx.rect(x, y, Math.min(bw, w - x), bh);
      ctx.fill();
    }
  }

  function drawLoopTracks() {
    const box = el.loopTracks;
    const inner = el.loopTracksInner;
    if (!box || !inner || !synth || !synth.looper) return;
    const l = synth.looper;
    let tracks = (l.tracks || []).filter((t) => t.notes && t.notes.length);
    const placeholder = tracks.length === 0;
    if (placeholder) {
      // плейсхолдер: одна пустая дорожка текущего канала
      tracks = [{ chan: l.chan || 0, muted: false, length_ms: l.length_ms || 0, events: 0, notes: [] }];
    }
    box.hidden = false;
    inner.textContent = "";
    for (const t of tracks) {
      const lane = document.createElement("div");
      lane.className = "loop-lane" + (t.muted ? " muted" : "") + (t.chan === l.chan ? " current" : "");
      const lbl = document.createElement("span");
      lbl.className = "loop-lane-label";
      lbl.textContent = "Ch" + (t.chan + 1);
      const cv = document.createElement("canvas");
      cv.className = "loop-lane-canvas";
      lane.append(lbl, cv);
      inner.append(lane);
      drawLane(cv, t, l.length_ms);
    }
  }

  function renderLooper() {
    if (!el.loopStatus || !synth || !synth.looper) return;
    const l = synth.looper;
    const binds = synth.bindings || {};
    if (el.loopChan && document.activeElement !== el.loopChan) el.loopChan.value = String(l.chan);
    if (el.loopRec) {
      el.loopRec.classList.toggle("rec-on", l.mode === "recording");
      el.loopRec.classList.toggle("bound", !!binds["loop:record"]);
    }
    if (el.loopPlay) {
      el.loopPlay.classList.toggle("play-on", l.mode === "playing");
      el.loopPlay.classList.toggle("bound", !!binds["loop:play"]);
    }
    if (el.loopStop) el.loopStop.classList.toggle("bound", !!binds["loop:stop"]);
    if (el.loopClear) el.loopClear.classList.toggle("bound", !!binds["loop:clear"]);
    if (el.loopMetro) {
      el.loopMetro.classList.toggle("metro-on", !!l.metronome);
      el.loopMetro.classList.toggle("bound", !!binds["loop:metronome"]);
    }
    if (el.loopBpmDown) el.loopBpmDown.classList.toggle("bound", !!binds["loop:bpm_down"]);
    if (el.loopBpmUp) el.loopBpmUp.classList.toggle("bound", !!binds["loop:bpm_up"]);
    if (el.loopChanPrev) el.loopChanPrev.classList.toggle("bound", !!binds["loop:chan_prev"]);
    if (el.loopChanNext) el.loopChanNext.classList.toggle("bound", !!binds["loop:chan_next"]);
    if (el.loopMute) {
      el.loopMute.classList.toggle("mute-on", !!l.muted);
      el.loopMute.classList.toggle("bound", !!binds["loop:mute"]);
    }
    if (el.loopBpm && document.activeElement !== el.loopBpm && typeof l.bpm === "number") {
      el.loopBpm.value = String(Math.round(l.bpm));
    }
    const nTracks = (l.tracks || []).filter((t) => t.notes && t.notes.length).length;
    if (l.mode === "recording") {
      el.loopStatus.textContent = `● запись Ch${l.chan + 1}… ${l.events} событий`;
    } else if (l.mode === "playing") {
      el.loopStatus.textContent = `▶ петля ${(l.length_ms / 1000).toFixed(1)} с · ${nTracks} дор. · ${l.events} событий`;
    } else if (l.events) {
      el.loopStatus.textContent = `■ стоп · петля ${(l.length_ms / 1000).toFixed(1)} с · ${nTracks} дор. · ${l.events} событий`;
    } else {
      el.loopStatus.textContent = "—";
    }
    if (el.loopHead && l.mode !== "playing") el.loopHead.style.display = "none";
    drawLoopTracks();
  }

  // ---- группы клавиш (зоны): разноцветные полосы под клавиатурой ----
  const ZONES_KEY = "audiopi.zones";
  const ZONE_COLORS = ["#4aa8ff", "#7dffa1", "#ffd166", "#ff8a65", "#c792ea", "#4dd0e1", "#f06292", "#aed581", "#ffb74d", "#9575cd"];
  let zones = loadZones();
  let editingZone = null;
  let zoneDrag = null;

  function zoneFromX(clientX) {
    const r = el.zoneStrip.getBoundingClientRect();
    const rel = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
    return Math.min(119, Math.max(24, 24 + Math.floor(rel * 96)));
  }

  function startZoneDrag(ev, index, side) {
    ev.preventDefault();
    ev.stopPropagation();
    zoneDrag = { index, side };
    editingZone = index;
    window.addEventListener("pointermove", onZoneDragMove);
    window.addEventListener("pointerup", onZoneDragEnd);
  }

  function onZoneDragMove(ev) {
    if (!zoneDrag) return;
    const z = zones[zoneDrag.index];
    if (!z) return;
    const n = zoneFromX(ev.clientX);
    if (zoneDrag.side === "left") z.low = Math.min(n, z.high);
    else z.high = Math.max(n, z.low);
    renderZones();
  }

  function onZoneDragEnd() {
    window.removeEventListener("pointermove", onZoneDragMove);
    window.removeEventListener("pointerup", onZoneDragEnd);
    if (zoneDrag) {
      zoneDrag = null;
      saveZones();
      renderZones();
    }
  }

  function loadZones() {
    try {
      const raw = JSON.parse(localStorage.getItem(ZONES_KEY) || "[]");
      if (Array.isArray(raw)) {
        return raw
          .filter((z) => z && typeof z.low === "number" && typeof z.high === "number")
          .map((z) => ({
            low: z.low,
            high: z.high,
            chan: typeof z.chan === "number" ? z.chan : 1,
            shift: typeof z.shift === "number" ? z.shift : 0,
          }));
      }
    } catch (e) {
      /* ignore */
    }
    return [];
  }

  function sendZones() {
    send({
      type: "zones",
      zones: zones.map((z) => ({ low: z.low, high: z.high, chan: z.chan, shift: z.shift || 0 })),
    });
  }

  function saveZones() {
    localStorage.setItem(ZONES_KEY, JSON.stringify(zones));
    sendZones();
  }

  function zoneColor(i) {
    return ZONE_COLORS[i % ZONE_COLORS.length];
  }

  function zonePresetName(z) {
    const ch = ((synth && synth.channels) || []).find((c) => c.chan === z.chan);
    return ch ? ch.preset : "Ch " + (z.chan + 1);
  }

  function renderZones() {
    const strip = el.zoneStrip;
    if (strip) {
      strip.textContent = "";
      strip.hidden = false;
      {
        zones.forEach((z, i) => {
          const bar = document.createElement("div");
          bar.className = "zone-bar" + (editingZone === i ? " editing" : "");
          bar.style.left = ((z.low - 24) / 96) * 100 + "%";
          bar.style.width = ((z.high - z.low + 1) / 96) * 100 + "%";
          bar.style.background = zoneColor(i);
          bar.title = `${noteName(z.low)}–${noteName(z.high)}${z.shift ? ` · ${z.shift > 0 ? "+" : ""}${z.shift}` : ""} · Ch ${z.chan + 1}`;
          const hl = document.createElement("span");
          hl.className = "zone-handle left";
          hl.title = "Потянуть границу";
          hl.addEventListener("pointerdown", (ev) => startZoneDrag(ev, i, "left"));
          const hr = document.createElement("span");
          hr.className = "zone-handle right";
          hr.title = "Потянуть границу";
          hr.addEventListener("pointerdown", (ev) => startZoneDrag(ev, i, "right"));
          const txt = document.createElement("span");
          txt.className = "zone-name";
          txt.textContent = zonePresetName(z);
          bar.append(hl, txt, hr);
          bar.addEventListener("click", () => {
            editingZone = i;
            renderZones();
          });
          bar.addEventListener("dblclick", (ev) => {
            ev.preventDefault();
            zones.splice(i, 1);
            editingZone = null;
            saveZones();
            renderZones();
          });
          strip.append(bar);
        });
      }
    }
    const ed = el.zoneEditor;
    if (!ed) return;
    ed.textContent = "";
    if (editingZone === null || !zones[editingZone]) {
      const hint = document.createElement("p");
      hint.className = "hint";
      hint.textContent = zones.length
        ? "Клик по полосе — редактировать группу; ＋ — добавить."
        : "Групп нет: вся клавиатура играет основным инструментом (Ch 1). Двойной клик по полосе или ＋ — добавить группу.";
      ed.append(hint);
      return;
    }
    const z = zones[editingZone];
    const row = document.createElement("div");
    row.className = "zone-row";

    const dot = document.createElement("span");
    dot.className = "zone-dot";
    dot.style.background = zoneColor(editingZone);

    const mkNoteSelect = (val, onChange) => {
      const s = document.createElement("select");
      for (let m = 24; m <= 119; m++) {
        const o = document.createElement("option");
        o.value = String(m);
        o.textContent = noteName(m);
        s.append(o);
      }
      s.value = String(val);
      s.addEventListener("change", () => onChange(Number(s.value)));
      return s;
    };
    const lowSel = mkNoteSelect(z.low, (v) => {
      z.low = Math.min(v, z.high);
      saveZones();
      renderZones();
    });
    const highSel = mkNoteSelect(z.high, (v) => {
      z.high = Math.max(v, z.low);
      saveZones();
      renderZones();
    });

    const psel = document.createElement("select");
    psel.className = "zone-preset";
    const presets = (synth && synth.presets) || [];
    const banks = new Map();
    for (const p of presets) {
      if (!banks.has(p.bank)) banks.set(p.bank, []);
      banks.get(p.bank).push(p);
    }
    for (const bank of [...banks.keys()].sort((a, b) => a - b)) {
      const g = document.createElement("optgroup");
      g.label = bank === 0 ? "Банк 0 — мелодические" : bank === 128 ? "Банк 128 — ударные" : "Банк " + bank;
      for (const p of banks.get(bank)) {
        const o = document.createElement("option");
        o.value = `${p.font}:${p.bank}:${p.prog}`;
        o.textContent = `${String(p.prog).padStart(3, "0")} — ${p.name}`;
        g.append(o);
      }
      psel.append(g);
    }
    const match = presets.find((p) => p.name === zonePresetName(z));
    if (match) psel.value = `${match.font}:${match.bank}:${match.prog}`;
    psel.addEventListener("change", () => {
      const [font, bank, prog] = psel.value.split(":").map(Number);
      send({ type: "select", chan: z.chan, font, bank, prog });
    });

    const csel = document.createElement("select");
    for (let c = 1; c <= 15; c++) {
      const o = document.createElement("option");
      o.value = String(c);
      o.textContent = "Ch " + (c + 1);
      csel.append(o);
    }
    csel.value = String(z.chan);
    csel.addEventListener("change", () => {
      z.chan = Number(csel.value);
      saveZones();
      renderZones();
    });

    // шифт (транспонирование) зоны в полутонах
    const ssel = document.createElement("select");
    ssel.className = "zone-shift";
    for (let s = -24; s <= 24; s++) {
      const o = document.createElement("option");
      o.value = String(s);
      o.textContent = (s > 0 ? "+" : "") + s;
      ssel.append(o);
    }
    ssel.value = String(z.shift || 0);
    ssel.addEventListener("change", () => {
      z.shift = Number(ssel.value);
      saveZones();
      renderZones();
    });

    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "gear-btn fx-remove-btn";
    rm.textContent = "✕";
    rm.title = "Удалить группу";
    rm.addEventListener("click", () => {
      zones.splice(editingZone, 1);
      editingZone = null;
      saveZones();
      renderZones();
    });

    const l1 = document.createElement("span");
    l1.className = "zone-lbl";
    l1.textContent = "от";
    const l2 = document.createElement("span");
    l2.className = "zone-lbl";
    l2.textContent = "до";
    const l3 = document.createElement("span");
    l3.className = "zone-lbl";
    l3.textContent = "шифт";
    row.append(dot, l1, lowSel, l2, highSel, l3, ssel, psel, csel, rm);
    ed.append(row);
  }

  function addZoneRange(lowIn, highIn) {
    const low = Math.max(24, Math.min(119, lowIn));
    const high = Math.max(low, Math.min(119, highIn));
    const used = new Set(zones.map((z) => z.chan));
    let chan = 1;
    while (used.has(chan) && chan < 15) chan++;
    zones.push({ low, high, chan, shift: 0 });
    editingZone = zones.length - 1;
    // новая группа получает инструмент, выбранный основным (тулбар / selectedChan)
    const mainName = zonePresetName({ chan: selectedChan });
    const pr = ((synth && synth.presets) || []).find((p) => p.name === mainName);
    if (pr) send({ type: "select", chan, font: pr.font, bank: pr.bank, prog: pr.prog });
    saveZones();
    renderZones();
  }

  if (el.zoneAddBtn) {
    el.zoneAddBtn.addEventListener("click", () => {
      let low = 24;
      let high = 47;
      if (zones.length) {
        const maxHigh = Math.max(...zones.map((z) => z.high));
        low = Math.min(maxHigh + 1, 119);
        high = Math.min(low + 23, 119);
      }
      addZoneRange(low, high);
    });
  }

  // двойной клик по пустому месту полосы — новая группа с этого места
  if (el.zoneStrip) {
    el.zoneStrip.addEventListener("dblclick", (ev) => {
      if (ev.target && ev.target.closest && ev.target.closest(".zone-bar")) return;
      const note = zoneFromX(ev.clientX);
      addZoneRange(note, note + 23);
    });
  }

  function bindFxButton(btn, name) {
    if (!btn) return;
    btn.addEventListener("click", (ev) => {
      // кнопка-переключатель на педали открывает настройки
      if (ev.target && ev.target.closest && ev.target.closest(".pedal-switch")) {
        openFxDialog(name);
        return;
      }
      const next = !fxState(name).active;
      // delay lives in the audio bridge (delay.*), reverb/chorus are FluidSynth settings
      const settingName =
        name === "delay" ? "delay.active"
        : name === "reverb" || name === "chorus" ? `synth.${name}.active`
        : `${name}.active`;
      send({ type: "set", name: settingName, value: next ? "1" : "0" });
    });
  }

  function fmtVal(v, step) {
    return Number(v).toFixed(step >= 1 ? 0 : 2);
  }

  function openFxDialog(name) {
    if (!el.fxDialog) return;
    fillFxDialog(name);
    el.fxDialog.showModal();
    renderFxDialog();
  }

  function fillFxDialog(name) {
    if (!el.fxDialog) return;
    const def = FX_DEFS[name];
    fxDialogFor = name;
    el.fxDialogTitle.textContent = def.title;
    el.fxDialogBody.textContent = "";
    const cur = fxState(name);
    for (const p of def.params) {
      const row = document.createElement("label");
      row.className = "fx-param";
      const label = document.createElement("span");
      label.textContent = p.label;
      const input = document.createElement("input");
      input.type = "range";
      input.min = String(p.min);
      input.max = String(p.max);
      input.step = String(p.step);
      input.dataset.key = p.key;
      let val = typeof cur[p.key] === "number" ? cur[p.key] : p.min;
      if (val < p.min) val = p.min;
      if (val > p.max) val = p.max;
      input.value = String(val);
      const out = document.createElement("output");
      out.textContent = fmtVal(val, p.step);
      input.addEventListener("input", () => {
        out.textContent = fmtVal(input.value, p.step);
        clearTimeout(input._timer);
        input._timer = setTimeout(() => {
          send({ type: "set", name: p.setting, value: String(Number(input.value)) });
        }, 120);
      });
      row.append(label, input, out);
      const pBindBtn = document.createElement("button");
      pBindBtn.type = "button";
      pBindBtn.className = "gear-btn";
      pBindBtn.textContent = "⚙";
      pBindBtn.title = "Назначить MIDI-ручку (CC) на этот параметр";
      pBindBtn.addEventListener("click", () => {
        send({ type: "learn", target: "param:" + p.setting, min: p.min, max: p.max });
      });
      const pBindVal = document.createElement("span");
      pBindVal.className = "param-bind-val";
      pBindVal.dataset.setting = p.setting;
      pBindVal.textContent = "—";
      row.append(pBindBtn, pBindVal);
      el.fxDialogBody.append(row);
    }

    // MIDI button binding (learn)
    const bindBox = document.createElement("div");
    bindBox.className = "fx-bind";
    const bindTitle = document.createElement("div");
    bindTitle.className = "fx-bind-title";
    bindTitle.textContent = "MIDI-кнопка";
    const bindRow = document.createElement("div");
    bindRow.className = "fx-bind-row";
    const bindVal = document.createElement("span");
    bindVal.id = "fxBindValue";
    bindVal.className = "fx-bind-value";
    bindVal.textContent = "не назначена";
    const bindBtn = document.createElement("button");
    bindBtn.type = "button";
    bindBtn.id = "fxBindBtn";
    bindBtn.textContent = "Назначить";
    bindBtn.addEventListener("click", () => {
      send({ type: "learn", target: "fx:" + name });
    });
    bindBtn.textContent = "⚙";
    bindBtn.className = "gear-btn";
    bindBtn.title = "Назначить MIDI-кнопку";
    const unbindBtn = document.createElement("button");
    unbindBtn.type = "button";
    unbindBtn.id = "fxUnbindBtn";
    unbindBtn.textContent = "×";
    unbindBtn.className = "gear-btn";
    unbindBtn.title = "Снять привязку";
    unbindBtn.addEventListener("click", () => {
      send({ type: "unbind", target: "fx:" + name });
    });
    bindRow.append(bindVal, bindBtn, unbindBtn);
    const bindHint = document.createElement("div");
    bindHint.id = "fxLearnHint";
    bindHint.className = "hint";
    bindHint.hidden = true;
    bindHint.textContent = "Нажми кнопку или клавишу на MIDI-клавиатуре…";
    bindBox.append(bindTitle, bindRow, bindHint);
    el.fxDialogBody.append(bindBox);

    // порядок педали в цепи + добавление/удаление
    {
      const inChain = fxChain.includes(name);
      const ord = document.createElement("div");
      ord.className = "fx-bind fx-order";
      const t = document.createElement("div");
      t.className = "fx-bind-title";
      t.textContent = "Цепь";
      const row = document.createElement("div");
      row.className = "fx-bind-row";
      const pos = document.createElement("span");
      pos.className = "fx-bind-value";
      pos.textContent = inChain
        ? `позиция ${fxChain.indexOf(name) + 1} из ${fxChain.length}`
        : "не в цепи";
      row.append(pos);
      if (inChain) {
        const left = document.createElement("button");
        left.type = "button";
        left.className = "gear-btn";
        left.textContent = "◀";
        left.title = "Раньше";
        left.addEventListener("click", () => {
          shiftInChain(name, -1);
          fillFxDialog(name);
          renderFxDialog();
        });
        const right = document.createElement("button");
        right.type = "button";
        right.className = "gear-btn";
        right.textContent = "▶";
        right.title = "Позже";
        right.addEventListener("click", () => {
          shiftInChain(name, 1);
          fillFxDialog(name);
          renderFxDialog();
        });
        const rm = document.createElement("button");
        rm.type = "button";
        rm.className = "gear-btn fx-remove-btn";
        rm.id = "fxRemoveBtn";
        rm.textContent = "✕";
        rm.title = "Убрать из цепи";
        rm.addEventListener("click", () => {
          removeFromChain(name);
          el.fxDialog.close();
        });
        row.append(left, right, rm);
      } else {
        const add = document.createElement("button");
        add.type = "button";
        add.className = "gear-btn";
        add.id = "fxAddToChainBtn";
        add.textContent = "＋";
        add.title = "Добавить в цепь";
        add.addEventListener("click", () => {
          addToChain(name);
          fillFxDialog(name);
          renderFxDialog();
        });
        row.append(add);
      }
      ord.append(t, row);
      el.fxDialogBody.append(ord);
    }
  }

  function renderFxDialog() {
    if (!fxDialogFor || !el.fxDialog || !el.fxDialog.open) return;
    const def = FX_DEFS[fxDialogFor];
    const cur = fxState(fxDialogFor);
    for (const p of def.params) {
      const input = el.fxDialogBody.querySelector(`input[data-key="${p.key}"]`);
      if (!input || input === document.activeElement) continue;
      const val = typeof cur[p.key] === "number" ? cur[p.key] : p.min;
      input.value = String(val);
      const out = input.parentElement.querySelector("output");
      if (out) out.textContent = fmtVal(val, p.step);
    }
    const bindVal = el.fxDialogBody.querySelector("#fxBindValue");
    const bindHint = el.fxDialogBody.querySelector("#fxLearnHint");
    const learning = synth.learning === fxDialogFor;
    if (bindVal) {
      const b = (synth.bindings || {})["fx:" + fxDialogFor];
      bindVal.textContent = learning ? "ожидание кнопки…" : b ? fmtBinding(b) : "не назначена";
    }
    if (bindHint) bindHint.hidden = !learning;

    // per-parameter MIDI knob bindings
    for (const p of def.params) {
      const elv = el.fxDialogBody.querySelector(`.param-bind-val[data-setting="${p.setting}"]`);
      if (!elv) continue;
      const target = "param:" + p.setting;
      if (synth.learning === target) elv.textContent = "…";
      else {
        const b = (synth.bindings || {})[target];
        elv.textContent = b ? fmtBinding(b) : "—";
      }
    }
  }

  function fmtBinding(b) {
    const [kind, num] = String(b).split(":");
    const n = Number(num);
    return kind === "cc" ? "CC " + n : "Нота " + n;
  }

  function renderFonts() {
    el.fonts.textContent = "";
    const fonts = synth.fonts || [];
    if (!fonts.length) {
      const p = document.createElement("p");
      p.className = "hint";
      p.textContent = "Звуковые банки не загружены";
      el.fonts.append(p);
      return;
    }
    for (const f of fonts) {
      const row = document.createElement("div");
      row.className = "font-row";
      const info = document.createElement("div");
      const name = document.createElement("div");
      name.className = "font-name";
      name.textContent = fontName(f) + "  #" + f.id;
      const path = document.createElement("div");
      path.className = "font-path";
      path.textContent = f.path;
      info.append(name, path);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "Выгрузить";
      btn.addEventListener("click", () => send({ type: "unload", id: f.id }));
      row.append(info, btn);
      el.fonts.append(row);
    }
  }

  // ---- on-screen keyboard: 8 octaves (C1..B8, MIDI 24..119) ----
  const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const PIANO_LOW = 24;
  const PIANO_HIGH = 119;
  const activeNotes = new Map();

  function isBlackKey(m) {
    return NOTE_NAMES[m % 12].includes("#");
  }

  function noteName(m) {
    return NOTE_NAMES[m % 12] + (Math.floor(m / 12) - 1);
  }

  function buildPiano() {
    if (!el.piano) return;
    el.piano.textContent = "";
    const whites = [];
    for (let m = PIANO_LOW; m <= PIANO_HIGH; m++) {
      if (!isBlackKey(m)) whites.push(m);
    }
    const whiteW = 100 / whites.length;

    for (const m of whites) {
      const key = document.createElement("div");
      key.className = "key white";
      key.dataset.midi = String(m);
      if (m % 12 === 0) {
        const label = document.createElement("span");
        label.className = "key-label";
        label.textContent = "C" + (Math.floor(m / 12) - 1);
        key.append(label);
      }
      key.addEventListener("pointerdown", (ev) => {
        ev.preventDefault();
        playKey(m);
      });
      el.piano.append(key);
    }

    for (let m = PIANO_LOW; m <= PIANO_HIGH; m++) {
      if (!isBlackKey(m)) continue;
      const prevWhiteIdx = whites.indexOf(m - 1);
      if (prevWhiteIdx < 0) continue;
      const key = document.createElement("div");
      key.className = "key black";
      key.dataset.midi = String(m);
      const w = whiteW * 0.62;
      key.style.width = w + "%";
      key.style.left = (prevWhiteIdx + 1) * whiteW - w / 2 + "%";
      key.addEventListener("pointerdown", (ev) => {
        ev.preventDefault();
        playKey(m);
      });
      el.piano.append(key);
    }
  }

  function playKey(m) {
    send({ type: "note", chan: selectedChan, key: m, vel: 100, on: true });
    setTimeout(() => send({ type: "note", chan: selectedChan, key: m, vel: 0, on: false }), 350);
  }

  function setKeyLit(m, on) {
    if (!el.piano) return;
    const count = activeNotes.get(m) || 0;
    const next = Math.max(0, count + (on ? 1 : -1));
    if (next === 0) activeNotes.delete(m);
    else activeNotes.set(m, next);
    const keyEl = el.piano.querySelector(`.key[data-midi="${m}"]`);
    if (keyEl) keyEl.classList.toggle("active", next > 0);
  }

  function clearPiano() {
    activeNotes.clear();
    if (el.piano) {
      for (const k of el.piano.querySelectorAll(".key.active")) k.classList.remove("active");
    }
  }

  if (el.channelSelect) {
    el.channelSelect.addEventListener("change", () => {
      selectedChan = Number(el.channelSelect.value) || 0;
      localStorage.setItem(CHAN_KEY, String(selectedChan));
      renderChannelSelect();
      renderPresetSelect();
    });
  }

  if (el.presetSelect) {
    el.presetSelect.addEventListener("change", () => {
      const [font, bank, prog] = el.presetSelect.value.split(":").map(Number);
      send({ type: "select", chan: selectedChan, font, bank, prog });
    });
  }

  let gainTimer = null;
  if (el.gain) {
    el.gain.addEventListener("input", () => {
      gainDragging = true;
      el.gainValue.textContent = Number(el.gain.value).toFixed(2);
      clearTimeout(gainTimer);
      gainTimer = setTimeout(() => {
        gainDragging = false;
        send({ type: "gain", value: Number(el.gain.value) });
      }, 120);
    });
  }

  renderFxChain();
  renderFxPresetSelect();
  initLooper();
  renderLooper();
  if (el.fxDialog) el.fxDialog.addEventListener("close", () => { bindDialogTarget = null; });
  window.addEventListener("resize", () => {
    if (el.loopTracks && !el.loopTracks.hidden) drawLoopTracks();
  });

  // MIDI bind rows: master gain and preset next/prev
  const bindRows = [
    ["param:gain", 0, 5, el.gainBindBtn, el.gainBindClear],
    ["act:preset_next", 0, 127, el.nextBindBtn, el.nextBindClear],
    ["act:preset_prev", 0, 127, el.prevBindBtn, el.prevBindClear],
  ];
  for (const [target, min, max, btn, clear] of bindRows) {
    if (btn) btn.addEventListener("click", () => {
      // gear by the gain value reveals the binding label and starts learn
      if (el.gainBindRow && target === "param:gain") {
        el.gainBindRow.hidden = !el.gainBindRow.hidden;
        if (el.gainBindRow.hidden) return;
      }
      send({ type: "learn", target, min, max });
    });
    if (clear) clear.addEventListener("click", () => {
      send({ type: "unbind", target });
      if (el.gainBindRow && target === "param:gain") el.gainBindRow.hidden = true;
    });
  }

  if (el.loadFont && el.fontPath) {
    el.loadFont.addEventListener("click", () => {
      const path = el.fontPath.value.trim();
      if (!path) return;
      send({ type: "load", path });
      el.fontPath.value = "";
    });
  }

  if (el.testNote) {
    el.testNote.addEventListener("click", () => {
      send({ type: "note", chan: selectedChan, key: 60, vel: 100, on: true });
      setTimeout(() => send({ type: "note", chan: selectedChan, key: 60, vel: 0, on: false }), 600);
    });
  }

  if (el.reset) el.reset.addEventListener("click", () => {
    send({ type: "reset" });
    clearPiano();
  });
  if (el.refresh) el.refresh.addEventListener("click", () => send({ type: "refresh" }));

  // MIDI control-signal buttons (stuck notes, panic, sustain)
  if (el.sigReset) {
    el.sigReset.addEventListener("click", () => {
      send({ type: "reset" });
      clearPiano();
    });
  }
  if (el.sigAllNotesOff) {
    el.sigAllNotesOff.addEventListener("click", () => {
      send({ type: "cc_all", ctrl: 123, value: 0 });
      clearPiano();
    });
  }
  if (el.sigAllSoundOff) {
    el.sigAllSoundOff.addEventListener("click", () => {
      send({ type: "cc_all", ctrl: 120, value: 0 });
      clearPiano();
    });
  }
  if (el.sigResetCtl) {
    el.sigResetCtl.addEventListener("click", () => {
      send({ type: "cc_all", ctrl: 121, value: 0 });
    });
  }
  if (el.sigSustainOff) {
    el.sigSustainOff.addEventListener("click", () => {
      send({ type: "cc_all", ctrl: 64, value: 0 });
    });
  }

  buildPiano();
  connect();
})();
