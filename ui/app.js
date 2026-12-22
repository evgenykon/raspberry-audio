// raspberry-audio UI: talks WebSocket to the Rust audio-server on :3000
(function () {
  "use strict";

  const params = new URLSearchParams(location.search);
  const WS_URL = params.get("ws") || `ws://${location.hostname}:3000/ws`;

  const el = {
    status: document.getElementById("status"),
    channels: document.getElementById("channels"),
    presets: document.getElementById("presets"),
    currentPresetText: document.getElementById("currentPresetText"),
    search: document.getElementById("search"),
    gain: document.getElementById("gain"),
    gainValue: document.getElementById("gainValue"),
    testNote: document.getElementById("testNote"),
    reset: document.getElementById("reset"),
    refresh: document.getElementById("refresh"),
    fonts: document.getElementById("fonts"),
    error: document.getElementById("error"),
  };

  let ws = null;
  let reconnectDelay = 1000;
  let synth = null;
  let selectedChan = 0;
  let search = "";
  let gainDragging = false;

  function setStatus(text, ok) {
    el.status.textContent = text;
    el.status.className = "status " + (ok ? "on" : "off");
  }

  function showError(text) {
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

  function render() {
    if (!synth) return;
    renderChannels();
    renderPresets();
    renderGain();
    renderFonts();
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
      });
      el.channels.append(row);
    }
  }

  function renderPresets() {
    el.presets.textContent = "";
    const current = (synth.channels || []).find((c) => c.chan === selectedChan);
    const bankNames = (synth.fonts || []).map(fontName).join(", ");
    el.currentPresetText.textContent = current
      ? `Сейчас: ${current.preset} (Ch ${selectedChan + 1})${bankNames ? " · " + bankNames : ""}`
      : `Сейчас: — (Ch ${selectedChan + 1})`;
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
    if (gainDragging) return;
    const gain = typeof synth.gain === "number" ? synth.gain : 0.5;
    el.gain.value = String(gain);
    el.gainValue.textContent = gain.toFixed(2);
  }

  function fontName(f) {
    const base = String(f.path || "").split("/").pop() || "шрифт " + f.id;
    return base.replace(/\.(sf2|sf3)$/i, "");
  }

  function renderFonts() {
    const names = (synth.fonts || []).map(fontName);
    el.fonts.textContent = names.length
      ? "Звуковой банк: " + names.join(", ")
      : "Звуковой банк не загружен";
  }

  el.search.addEventListener("input", () => {
    search = el.search.value.trim().toLowerCase();
    renderPresets();
  });

  let gainTimer = null;
  el.gain.addEventListener("input", () => {
    gainDragging = true;
    el.gainValue.textContent = Number(el.gain.value).toFixed(2);
    clearTimeout(gainTimer);
    gainTimer = setTimeout(() => {
      gainDragging = false;
      send({ type: "gain", value: Number(el.gain.value) });
    }, 120);
  });

  el.testNote.addEventListener("click", () => {
    send({ type: "note", chan: selectedChan, key: 60, vel: 100, on: true });
    setTimeout(() => send({ type: "note", chan: selectedChan, key: 60, vel: 0, on: false }), 600);
  });

  el.reset.addEventListener("click", () => send({ type: "reset" }));
  el.refresh.addEventListener("click", () => send({ type: "refresh" }));

  connect();
})();
