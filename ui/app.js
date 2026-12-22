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
    channels: $("channels"),
    presets: $("presets"),
    search: $("search"),
    channelSelect: $("channelSelect"),
    presetSelect: $("presetSelect"),
    // settings page
    gain: $("gain"),
    gainValue: $("gainValue"),
    reverb: $("reverb"),
    chorus: $("chorus"),
    fonts: $("fonts"),
    fontPath: $("fontPath"),
    loadFont: $("loadFont"),
    testNote: $("testNote"),
    reset: $("reset"),
    refresh: $("refresh"),
  };

  let ws = null;
  let reconnectDelay = 1000;
  let synth = null;
  let selectedChan = 0;
  let search = "";
  let gainDragging = false;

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
    if (el.channels) renderChannels();
    if (el.presets) renderPresets();
    if (el.channelSelect && el.presetSelect) renderCombos();
    if (el.gain) renderGain();
    if (el.reverb && el.chorus) renderToggles();
    if (el.fonts) renderFonts();
  }

  function renderCombos() {
    const channels = synth.channels || [];
    el.channelSelect.textContent = "";
    for (const ch of channels) {
      const opt = document.createElement("option");
      opt.value = String(ch.chan);
      opt.textContent = `Ch ${ch.chan + 1} — ${ch.preset}`;
      el.channelSelect.append(opt);
    }
    el.channelSelect.value = String(selectedChan);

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

  function renderChannels() {
    el.channels.textContent = "";
    for (const ch of synth.channels || []) {
      const row = document.createElement("div");
      row.className = "channel" + (ch.chan === selectedChan ? " active" : "");
      const num = document.createElement("span");
      num.className = "num";
      num.textContent = "Ch " + (ch.chan + 1);
      const name = document.createElement("span");
      name.textContent = ch.preset;
      row.append(num, name);
      row.addEventListener("click", () => {
        selectedChan = ch.chan;
        renderChannels();
        renderPresets();
        if (el.channelSelect) renderCombos();
      });
      el.channels.append(row);
    }
  }

  function renderPresets() {
    if (!el.presets) return;
    el.presets.textContent = "";
    const current = (synth.channels || []).find((c) => c.chan === selectedChan);
    const list = (synth.presets || []).filter((p) => {
      if (!search) return true;
      return p.name.toLowerCase().includes(search);
    });

    const banks = new Map();
    for (const p of list) {
      if (!banks.has(p.bank)) banks.set(p.bank, []);
      banks.get(p.bank).push(p);
    }

    for (const bank of [...banks.keys()].sort((a, b) => a - b)) {
      const title = document.createElement("div");
      title.className = "bank-title";
      const label = bank === 0 ? "Банк 0 — мелодические" : bank === 128 ? "Банк 128 — ударные" : "Банк " + bank;
      title.textContent = label + " → Канал " + (selectedChan + 1);
      el.presets.append(title);

      for (const p of banks.get(bank)) {
        const row = document.createElement("div");
        row.className = "preset" + (current && current.preset === p.name ? " current" : "");
        const code = document.createElement("span");
        code.className = "code";
        code.textContent = String(p.prog).padStart(3, "0");
        const name = document.createElement("span");
        name.textContent = p.name;
        row.append(code, name);
        row.addEventListener("click", () => {
          send({ type: "select", chan: selectedChan, font: p.font, bank: p.bank, prog: p.prog });
        });
        el.presets.append(row);
      }
    }

    if (!list.length) {
      const empty = document.createElement("p");
      empty.className = "hint";
      empty.textContent = "ничего не найдено";
      el.presets.append(empty);
    }
  }

  function renderGain() {
    if (!el.gain) return;
    const gain = typeof synth.gain === "number" ? synth.gain : 0.5;
    if (!gainDragging) {
      el.gain.value = String(gain);
      el.gainValue.textContent = gain.toFixed(2);
    }
  }

  function renderToggles() {
    el.reverb.checked = !!(synth.settings && synth.settings.reverb);
    el.chorus.checked = !!(synth.settings && synth.settings.chorus);
  }

  function renderFonts() {
    if (!el.fonts) return;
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

  if (el.search) {
    el.search.addEventListener("input", () => {
      search = el.search.value.trim().toLowerCase();
      renderPresets();
    });
  }

  if (el.channelSelect) {
    el.channelSelect.addEventListener("change", () => {
      selectedChan = Number(el.channelSelect.value);
      renderChannels();
      renderPresets();
      renderCombos();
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

  if (el.reverb) {
    el.reverb.addEventListener("change", () => {
      send({ type: "set", name: "synth.reverb.active", value: el.reverb.checked ? "1" : "0" });
    });
  }

  if (el.chorus) {
    el.chorus.addEventListener("change", () => {
      send({ type: "set", name: "synth.chorus.active", value: el.chorus.checked ? "1" : "0" });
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

  if (el.reset) el.reset.addEventListener("click", () => send({ type: "reset" }));
  if (el.refresh) el.refresh.addEventListener("click", () => send({ type: "refresh" }));

  connect();
})();
