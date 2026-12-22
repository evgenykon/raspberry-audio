# raspberry-audio

Превращает Raspberry Pi 4 в headless-MIDI-синтезатор: USB-MIDI-клавиатура → FluidSynth
(SoundFont) → аудиовыход Pi. Управление — по SSH, без монитора и клавиатуры.

Проверено на: Raspberry Pi 4 Model B, Raspberry Pi OS Lite 64-bit (Debian 13 trixie),
диск — SSD 240 ГБ на плате SupTronics X862 (M.2), IP `192.168.2.126`, hostname `audiopi`.

## Что ставится

| Компонент | Назначение |
|---|---|
| `fluidsynth` | программный синтезатор, читает SoundFont и ALSA-seq MIDI |
| `fluid-soundfont-gm` | банк General MIDI: `/usr/share/sounds/sf2/FluidR3_GM.sf2` (128 инструментов) |
| `alsa-utils` | `aplaymidi`, `amidi`, `aconnect` для проверки |
| `systemd/fluidsynth.service` | демон-синт, запускается при загрузке от обычного пользователя |
| `udev/90-midi-fluidsynth.rules` | перезапуск сервиса при подключении USB-MIDI (автоподключение порта) |

Звук идёт в ALSA напрямую (`-a alsa -o audio.alsa.device=hw:0,0`), без PulseAudio/PipeWire:
card 0 — 3.5 мм джек (`bcm2835 Headphones`), card 1/2 — HDMI (`vc4-hdmi0/1`).
Задержка на штатном джеке ~40 мс: контроллер не принимает период меньше 480 сэмплов
(в логе `Requested a period size of 256, got 480`).

## Установка

```bash
git clone https://github.com/evgenykon/raspberry-audio.git
cd raspberry-audio
sudo ./setup.sh                       # дефолты: hw:0,0, gain 0.5, FluidR3_GM.sf2
# опционально:
#   AUDIO_DEVICE=hw:1,0 GAIN=0.8 NEW_HOSTNAME=audiopi sudo -E ./setup.sh
```

Скрипт идемпотентен: ставит пакеты, кладёт unit и udev-правило, включает сервис.

## Проверка

```bash
sudo systemctl status fluidsynth        # active (running)
aconnect -l                             # client 128: 'audiopi' — порт синта
./scripts/test-note.sh                  # тестовая мелодия (до-мажор) через aplaymidi
```

`./scripts/test-note.sh` пишет однонотный/аккордовый MIDI-файл в `/tmp/test.mid` и играет его
в порт синта; во время проигрывания `cat /proc/asound/card0/pcm0p/sub0/status` должен показывать
`state: RUNNING` с pid процесса fluidsynth.

## Веб-интерфейс

Управление банком звуков из браузера: сервер на Rust живёт в системе (systemd), UI — в контейнере.

```
        браузер ──http://audiopi:8080──▶ [docker: nginx + статика ui/]
            │
            └────ws://audiopi:3000/ws────▶ [systemd: audio-server (Rust)] ──TCP 127.0.0.1:9800──▶ fluidsynth
```

- `server/` — Rust-сервер (axum): WebSocket `/ws`, `GET /api/state`, `GET /healthz`; говорит с
  TCP-шеллом FluidSynth (`FLUID_ADDR`, по умолчанию `127.0.0.1:9800`), слушает `BIND_ADDR`
  (`0.0.0.0:3000`). Бинарь для aarch64 собирается в GitHub Actions и публикуется в релиз
  `build-N` (asset `audio-server`).
- `ui/` — статическая страница (без сборки): каналы 1–16, поиск и выбор пресета
  (General MIDI: банк 0 — мелодические, 128 — ударные), громкость, тестовая нота.
- `docker-compose.yml` — контейнер `raspberry-audio-ui` (nginx:alpine) на порту 8080.

Установка на Pi (после `setup.sh` и установки Docker):

```bash
# 1. сервер (systemd)
sudo server/install.sh                 # скачает свежий бинарь из GitHub Release, включит сервис
# 2. UI в контейнере
docker compose up -d --build
# 3. открыть
#    http://audiopi:8080  (или http://192.168.2.126:8080)
```

Протокол WebSocket (JSON): клиент шлёт
`{"type":"select","chan":0,"font":1,"bank":0,"prog":40}`,
`{"type":"gain","value":0.5}`, `{"type":"note","chan":0,"key":60,"vel":100,"on":true}`,
`{"type":"reset"}`, `{"type":"refresh"}`; сервер рассылает всем
`{"type":"state","state":{gain,fonts,presets,channels}}` или `{"type":"error","message":…}`.
Каналы в шелле FluidSynth 0-based (`chan 0` = первый канал в выдаче `channels`).

## MIDI-клавиатура

Класс-совместимая USB-MIDI-клавиатура определяется ядром автоматически (`snd-usb-audio`).
udev-правило перезапускает `fluidsynth`, тот при старте подключает все входящие ALSA-seq-порты
(`midi.autoconnect=1`). Если воткнул клавиатуру, а звука нет:

```bash
amidi -l; aconnect -l
sudo systemctl restart fluidsynth
```

## Полезное

- Сменить банк: положить `.sf2/.sf3` в `/usr/share/sounds/sf2/` и поправить `SOUND_FONT` в
  `/etc/systemd/system/fluidsynth.service`, затем `systemctl daemon-reload && systemctl restart fluidsynth`.
- Громкость: `GAIN` в `ExecStart` (`-g`, 0..10), при желании `amixer -c 0 sset PCM ...`.
- Выход HDMI: `AUDIO_DEVICE=hw:1,0` (card 1 = `vc4-hdmi0`).
- Реальная задержка: `-z` (период) и `audio.periods`; меньше 480 на bcm2835 не принимается.
