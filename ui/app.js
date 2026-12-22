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
    midiSignals: $("midiSignals"),
    gain: $("gain"),
    gainValue: $("gainValue"),
    vuL: $("vuL"),
    vuR: $("vuR"),
    fxReverb: $("fxReverb"),
    fxChorus: $("fxChorus"),
    fxDelay: $("fxDelay"),
    fxDialog: $("fxDialog"),
    fxDialogTitle: $("fxDialogTitle"),
    fxDialogBody: $("fxDialogBody"),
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
  const fxPending = {};

  function setStatus(text, ok) {
    if (!el.status) return;
    el.status.textContent = text;
    el.status.className = "status " + (ok ? "on" : "off");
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
    if (el.fxReverb) renderFxButtons();
    if (el.fonts) renderFonts();
    renderFxDialog();
    renderBindRows();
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
  };

  function fxState(name) {
    return (synth && synth.settings && synth.settings[name]) || { active: false };
  }

  function renderFxButtons() {
    const clearBusy = (btn, name) => {
      if (fxPending[name] !== undefined && fxState(name).active === fxPending[name]) {
        delete fxPending[name];
        btn.classList.remove("busy");
      }
    };
    if (el.fxReverb) {
      el.fxReverb.classList.toggle("active", !!fxState("reverb").active);
      clearBusy(el.fxReverb, "reverb");
    }
    if (el.fxChorus) {
      el.fxChorus.classList.toggle("active", !!fxState("chorus").active);
      clearBusy(el.fxChorus, "chorus");
    }
    if (el.fxDelay) {
      el.fxDelay.classList.toggle("active", !!fxState("delay").active);
      clearBusy(el.fxDelay, "delay");
    }
  }

  function bindFxButton(btn, name) {
    if (!btn) return;
    let timer = null;
    // показываем обводку сразу по нажатию, не дожидаясь детекта двойного клика
    btn.addEventListener("pointerdown", () => btn.classList.add("busy"));
    btn.addEventListener("click", () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        const next = !fxState(name).active;
        fxPending[name] = next;
        btn.classList.add("busy");
        // fallback: never leave the spinner stuck
        setTimeout(() => {
          if (fxPending[name] !== undefined) {
            delete fxPending[name];
            btn.classList.remove("busy");
          }
        }, 4000);
        // delay lives in the audio bridge (delay.*), reverb/chorus are FluidSynth settings
        const settingName = name === "delay" ? "delay.active" : `synth.${name}.active`;
        send({ type: "set", name: settingName, value: next ? "1" : "0" });
      }, 230);
    });
    btn.addEventListener("dblclick", () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      btn.classList.remove("busy");
      openFxDialog(name);
    });
  }

  function fmtVal(v, step) {
    return Number(v).toFixed(step >= 1 ? 0 : 2);
  }

  function openFxDialog(name) {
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

    el.fxDialog.showModal();
    renderFxDialog();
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

  bindFxButton(el.fxReverb, "reverb");
  bindFxButton(el.fxChorus, "chorus");
  bindFxButton(el.fxDelay, "delay");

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
