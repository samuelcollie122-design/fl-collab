# name=FL Collab
# url=https://github.com/
#
# Follow-along for the FL Collab app: sends what's happening in FL Studio (tempo, play/stop,
# song position, the current pattern and its step grid) to the app, which shares it with
# your friends. It only reads; it never changes your project.
#
# Setup (once): Options > MIDI settings. Under Input, pick "FL Collab", set Controller type to
# "FL Collab (user)" and Port to 200. Under Output, pick "FL Collab" and set Port to 200.
# The FL Collab app must be running before FL Studio starts (it creates the "FL Collab" port).
#
# Wire format: F0 7D 46 <msg id 0-126> <chunk index> <chunk count> <ascii json> F7

import transport
import mixer
import channels
import patterns
import device
import midi

try:
    import json as _json

    def dumps(obj):
        return _json.dumps(obj, ensure_ascii=True, separators=(",", ":"))
except ImportError:  # FL's bundled Python may not have json

    def _esc(s):
        out = []
        for ch in s:
            o = ord(ch)
            if ch == '"':
                out.append('\\"')
            elif ch == "\\":
                out.append("\\\\")
            elif o < 32 or o > 126:
                out.append("\\u%04x" % (o & 0xFFFF))
            else:
                out.append(ch)
        return '"' + "".join(out) + '"'

    def dumps(obj):
        if obj is None:
            return "null"
        if obj is True:
            return "true"
        if obj is False:
            return "false"
        if isinstance(obj, (int, float)):
            return repr(obj)
        if isinstance(obj, str):
            return _esc(obj)
        if isinstance(obj, (list, tuple)):
            return "[" + ",".join(dumps(x) for x in obj) + "]"
        if isinstance(obj, dict):
            return "{" + ",".join(_esc(str(k)) + ":" + dumps(v) for k, v in obj.items()) + "}"
        return _esc(str(obj))


MANUFACTURER = 0x7D
TAG = 0x46  # 'F' for follow
CHUNK = 200
MAX_CHANNELS = 64
MAX_STEPS = 64
TICK_MS = 250
HEARTBEAT_MS = 3000

_state = {"msg": 0, "last_full": "", "last_tick": "", "last_sent": 0, "last_check": 0}


def _send(payload):
    data = dumps(payload)
    raw = [ord(ch) & 0x7F for ch in data]
    chunks = [raw[i:i + CHUNK] for i in range(0, len(raw), CHUNK)] or [[]]
    _state["msg"] = (_state["msg"] + 1) % 0x7F  # 0x7F is reserved for requests from the app
    for idx, chunk in enumerate(chunks):
        device.midiOutSysex(bytes([0xF0, MANUFACTURER, TAG, _state["msg"], idx, len(chunks)] + chunk + [0xF7]))


def _safe(fn, default=None):
    try:
        return fn()
    except Exception:
        return default


def _tempo():
    t = _safe(mixer.getCurrentTempo)
    if t is None:
        return None
    if t > 1000:
        t = t / 1000.0
    return round(float(t), 2)


def _pattern_length(pat):
    n = _safe(lambda: patterns.getPatternLength(pat), 16)
    try:
        n = int(n)
    except Exception:
        n = 16
    return max(1, min(MAX_STEPS, n))


def full_state():
    pat = _safe(patterns.patternNumber, 1)
    length = _pattern_length(pat)
    count = min(MAX_CHANNELS, _safe(channels.channelCount, 0) or 0)
    chans = []
    for i in range(count):
        steps = "".join("1" if _safe(lambda: channels.getGridBit(i, p), 0) else "0" for p in range(length))
        chans.append({
            "name": _safe(lambda: channels.getChannelName(i), "") or "",
            "color": (_safe(lambda: channels.getChannelColor(i), 0) or 0) & 0xFFFFFF,
            "muted": bool(_safe(lambda: channels.isChannelMuted(i), False)),
            "steps": steps,
        })
    return {
        "k": "full",
        "bpm": _tempo(),
        "playing": bool(_safe(transport.isPlaying, False)),
        "recording": bool(_safe(transport.isRecording, False)),
        "mode": "song" if _safe(transport.getLoopMode, 0) == 1 else "pattern",
        "pattern": pat,
        "patternName": _safe(lambda: patterns.getPatternName(pat), "") or "",
        "length": length,
        "selected": _safe(channels.selectedChannel, -1),
        "channels": chans,
    }


def tick_state():
    return {
        "k": "tick",
        "pos": _safe(transport.getSongPosHint, "") or "",
        "step": _safe(lambda: transport.getSongPos(midi.SONGLENGTH_ABSTICKS), 0),
        "peak": round(float(_safe(lambda: mixer.getTrackPeaks(0, midi.PEAK_LR), 0) or 0), 3),
        "playing": bool(_safe(transport.isPlaying, False)),
    }


def _now_ms():
    import time
    return int(time.time() * 1000)


def update(force=False):
    now = _now_ms()
    if not force and now - _state["last_check"] < TICK_MS:
        return
    _state["last_check"] = now
    full = full_state()
    fs = dumps(full)
    if force or fs != _state["last_full"] or now - _state["last_sent"] > HEARTBEAT_MS:
        _state["last_full"] = fs
        _state["last_sent"] = now
        _send(full)
    tick = tick_state()
    ts = dumps(tick)
    if tick["playing"] or ts != _state["last_tick"]:
        _state["last_tick"] = ts
        _send(tick)


def OnInit():
    update(force=True)


def OnIdle():
    update()


def OnRefresh(flags):
    update()


def OnSysEx(event):
    # The app asks for a full update with F0 7D 46 7F 52 F7. Ignore anything else (including our own echo).
    data = event.sysex
    if data and len(data) >= 5 and data[1] == MANUFACTURER and data[2] == TAG and data[3] == 0x7F and data[4] == 0x52:
        update(force=True)
        event.handled = True
