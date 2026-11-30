from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from datetime import datetime, timezone
from pathlib import Path
import base64
import ctypes
import json
import os
import subprocess
import threading
import time
import webbrowser

try:
    import psutil
except ImportError:
    print("Missing dependency: psutil. Run: python -m pip install -r requirements.txt")
    raise SystemExit(1)

VERSION = 6
import sys
FROZEN = getattr(sys, "frozen", False)
# When running as VITAL.exe (PyInstaller), the web files live in a temp bundle
# folder, but user data must live next to the .exe so it is never lost.
WEB_ROOT = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent)) if FROZEN else Path(__file__).resolve().parent
ROOT = Path(sys.executable).resolve().parent if FROZEN else Path(__file__).resolve().parent
HOST = "127.0.0.1"
PORT = 8765
ALLOWED_HOSTS = {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}
ALLOWED_ORIGINS = {f"http://127.0.0.1:{PORT}", f"http://localhost:{PORT}"}

DATA_FILE = ROOT / "vital_sessions.json"        # your gaming history
SETTINGS_FILE = ROOT / "vital_settings.json"    # reminder settings (synced from the website)
CUSTOM_GAMES_FILE = ROOT / "custom_games.txt"   # optional: add your own games here
GAME_LIMITS_FILE = ROOT / "per_game_limits.json"  # per-game daily limits, in minutes

POLL_SECONDS = 3          # how often the helper looks for games
END_GRACE_SECONDS = 30    # a game must be gone this long before the session ends
MIN_SESSION_SECONDS = 60  # shorter sessions are ignored (e.g. a game that crashed on start)

# Process name (lower case, as shown in Task Manager > Details)  ->  name shown in VITAL.
# Launchers such as Riot Client / Steam / Epic are NOT listed, only the real games.
GAMES = {
    "valorant.exe": "VALORANT",
    "valorant-win64-shipping.exe": "VALORANT",
    "league of legends.exe": "League of Legends",
    "cs2.exe": "Counter-Strike 2",
    "dota2.exe": "Dota 2",
    "fortniteclient-win64-shipping.exe": "Fortnite",
    "r5apex.exe": "Apex Legends",
    "r5apex_dx12.exe": "Apex Legends",
    "overwatch.exe": "Overwatch 2",
    "rocketleague.exe": "Rocket League",
    "rainbowsix.exe": "Rainbow Six Siege",
    "tslgame.exe": "PUBG",
    "gta5.exe": "Grand Theft Auto V",
    "genshinimpact.exe": "Genshin Impact",
    "eldenring.exe": "Elden Ring",
    "robloxplayerbeta.exe": "Roblox",
}

BASE_GAMES = dict(GAMES)   # built-in games (cannot be removed from the website)
CUSTOM_GAMES = set()       # exe names loaded from / added to custom_games.txt
GAME_LIMITS = {}           # game name -> daily limit in minutes


def save_custom_games():
    lines = [f"{exe} = {GAMES[exe]}" for exe in sorted(CUSTOM_GAMES) if exe in GAMES]
    CUSTOM_GAMES_FILE.write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")


def load_game_limits():
    try:
        data = json.loads(GAME_LIMITS_FILE.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            GAME_LIMITS.clear()
            for game, minutes in data.items():
                if isinstance(minutes, (int, float)) and minutes > 0:
                    GAME_LIMITS[str(game)] = int(minutes)
    except (OSError, ValueError):
        pass


def save_game_limits():
    GAME_LIMITS_FILE.write_text(json.dumps(GAME_LIMITS, indent=1), encoding="utf-8")


def startup_link():
    appdata = os.environ.get("APPDATA", "")
    if not appdata:
        return None
    return Path(appdata) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup" / "VITAL.lnk"


def autostart_enabled():
    link = startup_link()
    return bool(link and link.exists())


def idle_seconds():
    """Seconds since the last keyboard/mouse input on Windows (0 elsewhere / on error)."""
    if os.name != "nt":
        return 0.0
    try:
        class LASTINPUTINFO(ctypes.Structure):
            _fields_ = [("cbSize", ctypes.c_uint), ("dwTime", ctypes.c_uint)]
        info = LASTINPUTINFO()
        info.cbSize = ctypes.sizeof(LASTINPUTINFO)
        if not ctypes.windll.user32.GetLastInputInfo(ctypes.byref(info)):
            return 0.0
        tick = ctypes.windll.kernel32.GetTickCount()
        return max(0.0, (tick - info.dwTime) / 1000.0)
    except Exception:
        return 0.0


# ---------------------------------------------------------------- settings
SETTING_LIMITS = {
    "break_minutes": (1, 10000),
    "break_length_minutes": (1, 120),
    "water_minutes": (1, 10000),
    "stretch_minutes": (1, 10000),
    "eye_minutes": (1, 10000),
    "daily_goal_minutes": (0, 1440),   # 0 = no daily limit
    "late_hour": (-1, 23),             # -1 = no late-night warning
    "notify": (0, 1),                  # Windows pop-up notifications on/off
    "afk_minutes": (1, 60),            # pause tracking after this long with no input
    "quiet_start": (-1, 23),           # -1 = quiet hours off
    "quiet_end": (-1, 23),             # -1 = quiet hours off
    "focus_mode": (0, 1),              # suppress water/stretch/eye reminders
}
settings = {
    "break_minutes": 60, "break_length_minutes": 5, "water_minutes": 45, "stretch_minutes": 50,
    "eye_minutes": 20, "daily_goal_minutes": 180, "late_hour": 1, "notify": 1,
    "afk_minutes": 5, "quiet_start": -1, "quiet_end": -1, "focus_mode": 0,
}

REMINDERS = {
    "break": ("Time for a break", "Take a short pause away from the game."),
    "water": ("Water reminder", "Time to get a drink of water."),
    "stretch": ("Stretch reminder", "Stand up and move gently if comfortable."),
    "eye": ("Eye rest", "Look at something far away for a little while."),
}


def apply_settings(new):
    for key, (lo, hi) in SETTING_LIMITS.items():
        value = new.get(key)
        if isinstance(value, bool):
            value = int(value)
        if isinstance(value, (int, float)) and lo <= value <= hi:
            settings[key] = int(value)


def load_settings():
    try:
        apply_settings(json.loads(SETTINGS_FILE.read_text(encoding="utf-8")))
    except (OSError, ValueError):
        pass


def save_settings():
    SETTINGS_FILE.write_text(json.dumps(settings, indent=1), encoding="utf-8")


def load_custom_games():
    """custom_games.txt lines look like:  mygame.exe = My Game Name   (# starts a comment)"""
    if not CUSTOM_GAMES_FILE.exists():
        return
    for line in CUSTOM_GAMES_FILE.read_text(encoding="utf-8", errors="ignore").splitlines():
        line = line.split("#", 1)[0].strip()
        if not line:
            continue
        exe, _, label = line.partition("=")
        exe = exe.strip().lower()
        if exe:
            GAMES[exe] = label.strip() or exe
            CUSTOM_GAMES.add(exe)


# ---------------------------------------------------------------- Windows notifications
def _toast_script():
    return r'''
$ErrorActionPreference = 'Stop'
$title = $env:VITAL_TITLE
$msg = $env:VITAL_MSG
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
  $t = [System.Security.SecurityElement]::Escape($title)
  $m = [System.Security.SecurityElement]::Escape($msg)
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml("<toast><visual><binding template='ToastGeneric'><text>$t</text><text>$m</text></binding></visual></toast>")
  $toast = New-Object Windows.UI.Notifications.ToastNotification $xml
  $id = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($id).Show($toast)
} catch {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  $n = New-Object System.Windows.Forms.NotifyIcon
  $n.Icon = [System.Drawing.SystemIcons]::Information
  $n.BalloonTipTitle = $title
  $n.BalloonTipText = $msg
  $n.Visible = $true
  $n.ShowBalloonTip(8000)
  Start-Sleep -Seconds 9
  $n.Dispose()
}
'''


def _show_toast(title, message):
    if os.name != "nt":
        print(f"[VITAL] notification: {title} - {message}")
        return
    try:
        encoded = base64.b64encode(_toast_script().encode("utf-16-le")).decode("ascii")
        env = dict(os.environ, VITAL_TITLE=title, VITAL_MSG=message)
        subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
             "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
            env=env, timeout=20, creationflags=0x08000000,  # CREATE_NO_WINDOW
        )
    except Exception as exc:
        print(f"[VITAL] could not show notification: {exc}")


def notify(title, message):
    threading.Thread(target=_show_toast, args=(title, message), daemon=True).start()


# ---------------------------------------------------------------- session storage
lock = threading.Lock()
state = {"sessions": [], "active": None}  # active: {"startTs", "lastSeenTs", "game"}
live = {"found": [], "idle_seconds": 0.0, "afk": False}  # games running right now (not saved to disk)
rem = {"clocks": {k: 0.0 for k in REMINDERS}, "break_until": 0.0, "late_last": 0.0, "goal_day": "", "snooze": {}, "game_limit_notified": set()}
events = []                               # recent reminders, polled by the website
_event_id = [0]


def push_event(kind, title, message):
    """Caller holds the lock."""
    _event_id[0] += 1
    events.append({"id": _event_id[0], "kind": kind, "title": title, "message": message, "ts": int(time.time())})
    del events[:-30]
    if settings["notify"]:
        notify(title, message)


def iso(ts):
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def parse_iso(text):
    return datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp()


def save_state():
    tmp = DATA_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, indent=1), encoding="utf-8")
    os.replace(tmp, DATA_FILE)


def finish_active():
    """Close the active session (caller holds the lock). The end time is the last moment the game was seen."""
    act = state["active"]
    state["active"] = None
    if act:
        seconds = int(act["lastSeenTs"] - act["startTs"])
        if seconds >= MIN_SESSION_SECONDS:
            state["sessions"].append({
                "startedAt": iso(act["startTs"]),
                "endedAt": iso(act["lastSeenTs"]),
                "seconds": seconds,
                "game": act["game"],
            })
    save_state()


def load_state():
    try:
        saved = json.loads(DATA_FILE.read_text(encoding="utf-8"))
        state["sessions"] = list(saved.get("sessions", []))
        state["active"] = saved.get("active")
    except (OSError, ValueError):
        pass
    if state["active"]:  # helper was closed while a game was running: close that session now
        with lock:
            finish_active()


# ---------------------------------------------------------------- reminders (run while a game session is active)
def is_late(hour):
    late = settings["late_hour"]
    if late < 0:
        return False
    return (hour >= late or hour < 5) if late >= 12 else (late <= hour < 5)


def today_seconds(now):
    midnight = datetime.now().replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
    spans = []
    for s in state["sessions"]:
        try:
            spans.append((parse_iso(s["startedAt"]), parse_iso(s["endedAt"])))
        except (KeyError, ValueError):
            continue
    if state["active"]:
        spans.append((state["active"]["startTs"], now))
    return sum(max(0.0, min(b, now) - max(a, midnight)) for a, b in spans)


def today_seconds_for_game(now, game):
    midnight = datetime.now().replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
    total = 0.0
    for s in state["sessions"]:
        if s.get("game") != game:
            continue
        try:
            a, b = parse_iso(s["startedAt"]), parse_iso(s["endedAt"])
        except (KeyError, ValueError):
            continue
        total += max(0.0, min(b, now) - max(a, midnight))
    act = state["active"]
    if act and act.get("game") == game:
        total += max(0.0, now - max(act["startTs"], midnight))
    return total


def in_quiet_hours(hour=None):
    start, end = settings["quiet_start"], settings["quiet_end"]
    if start < 0 or end < 0 or start == end:
        return False
    h = datetime.now().hour if hour is None else hour
    return (start <= h < end) if start < end else (h >= start or h < end)


def start_break(now):
    until = now + settings["break_length_minutes"] * 60
    rem["break_until"] = until
    for kind in ("break", "eye", "stretch"):   # these timers restart after the break
        rem["clocks"][kind] = until


def reminder_step(now):
    """Caller holds the lock."""
    if not state["active"]:
        return
    quiet = in_quiet_hours()
    focus = bool(settings["focus_mode"])
    if now >= rem["break_until"]:
        for kind, (title, message) in REMINDERS.items():
            if now < rem["snooze"].get(kind, 0.0):
                continue  # snoozed
            if quiet and kind != "break":
                continue  # quiet hours: only breaks get through
            if focus and kind in ("water", "stretch", "eye"):
                continue  # focus mode: keep break (and late/goal below)
            if now - rem["clocks"][kind] >= settings[kind + "_minutes"] * 60:
                rem["clocks"][kind] = now
                push_event(kind, title, message)
    if quiet:
        return  # late-night, daily-goal and per-game warnings also wait for quiet hours to end
    if is_late(datetime.now().hour) and now - rem["late_last"] >= 3600:
        rem["late_last"] = now
        push_event("late", "It's getting late", "Late sessions cost sleep. Consider wrapping up soon.")
    goal = settings["daily_goal_minutes"]
    today = datetime.now().strftime("%Y-%m-%d")
    if goal > 0 and rem["goal_day"] != today and today_seconds(now) >= goal * 60:
        rem["goal_day"] = today
        push_event("goal", "Daily limit reached", f"You've reached today's {goal}-minute gaming limit.")
    game = state["active"].get("game")
    limit = GAME_LIMITS.get(game, 0) if game else 0
    if limit > 0 and (today, game) not in rem["game_limit_notified"] and today_seconds_for_game(now, game) >= limit * 60:
        rem["game_limit_notified"].add((today, game))
        push_event("game-limit", f"{game} limit reached", f"You've reached today's {limit}-minute limit for {game}.")


def reset_reminders(now):
    for kind in rem["clocks"]:
        rem["clocks"][kind] = now
    rem["break_until"] = 0.0


# ---------------------------------------------------------------- game detection
def scan_games():
    found = []
    for proc in psutil.process_iter(["pid", "name"]):
        try:
            name = (proc.info.get("name") or "").lower()
            if name in GAMES:
                found.append({"pid": proc.info["pid"], "process": proc.info["name"], "game": GAMES[name]})
        except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
            continue
    return found


def tracker_loop():
    last_saved = 0.0
    while True:
        try:
            found = scan_games()
            now = time.time()
            with lock:
                live["found"] = found
                idle = idle_seconds()
                live["idle_seconds"] = idle
                live["afk"] = idle >= settings["afk_minutes"] * 60
                act = state["active"]
                if found:
                    keep = next((f for f in found if act and f["game"] == act["game"]), None)
                    chosen = keep or found[0]
                    if act is None:
                        if not live["afk"]:
                            state["active"] = {"startTs": now, "lastSeenTs": now, "game": chosen["game"]}
                            reset_reminders(now)
                            save_state()
                            last_saved = now
                    elif chosen["game"] != act["game"]:
                        # switched games: close the old session, start a new one
                        finish_active()
                        state["active"] = {"startTs": now, "lastSeenTs": now, "game": chosen["game"]}
                        reset_reminders(now)
                        save_state()
                        last_saved = now
                    elif not live["afk"]:
                        # AFK: do not extend lastSeenTs, so the session ends via the grace period
                        act["lastSeenTs"] = now
                        if now - last_saved >= 30:
                            save_state()
                            last_saved = now
                elif act is not None and now - act["lastSeenTs"] >= END_GRACE_SECONDS:
                    finish_active()
                reminder_step(now)
        except Exception as exc:  # never let the tracker thread die
            print(f"[VITAL] tracker error: {exc}")
        time.sleep(POLL_SECONDS)


# ---------------------------------------------------------------- API payloads
def get_status():
    with lock:
        found = list(live["found"])
        act = state["active"]
        session = None
        if act:
            session = {
                "active": True,
                "startedAt": iso(act["startTs"]),
                "game": act["game"],
                "seconds": int(time.time() - act["startTs"]),
            }
        return {
            "ok": True,
            "version": VERSION,
            "game_running": bool(found),
            "valorant_running": any(p["game"] == "VALORANT" for p in found),  # for older script.js copies
            "game": found[0]["game"] if found else None,
            "processes": found,
            "session": session,
            "reminders": {
                "clocks": {k: int(v * 1000) for k, v in rem["clocks"].items()},
                "break_until": int(rem["break_until"] * 1000),
            },
            "events": list(events[-10:]),
            "idle_seconds": int(live.get("idle_seconds", 0)),
            "afk": bool(live.get("afk", False)),
            "autostart": autostart_enabled(),
            "game_limits": dict(GAME_LIMITS),
            "settings": dict(settings),
        }


def get_sessions():
    with lock:
        return {"ok": True, "sessions": list(state["sessions"])}


def get_game_stats():
    """What games were played, and for how long - totals from every saved session
    plus the session running right now."""
    with lock:
        now = time.time()
        midnight = datetime.now().replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
        week_start = midnight - datetime.now().weekday() * 86400  # Monday 00:00 local
        games = {}

        def add(game, seconds, start_ts, end_ts):
            if seconds <= 0:
                return
            g = games.setdefault(game or "Manual", {
                "game": game or "Manual", "totalSeconds": 0, "todaySeconds": 0,
                "weekSeconds": 0, "sessions": 0, "longestSeconds": 0, "lastPlayedAt": None,
            })
            g["totalSeconds"] += int(seconds)
            g["sessions"] += 1
            g["longestSeconds"] = max(g["longestSeconds"], int(seconds))
            g["todaySeconds"] += int(max(0.0, min(end_ts, now) - max(start_ts, midnight)))
            g["weekSeconds"] += int(max(0.0, min(end_ts, now) - max(start_ts, week_start)))
            if g["lastPlayedAt"] is None or end_ts > parse_iso(g["lastPlayedAt"]):
                g["lastPlayedAt"] = iso(end_ts)

        for sess in state["sessions"]:
            try:
                add(sess.get("game"), sess.get("seconds", 0),
                    parse_iso(sess["startedAt"]), parse_iso(sess["endedAt"]))
            except (KeyError, ValueError, TypeError):
                continue
        act = state["active"]
        active_game = None
        if act:
            active_game = act["game"]
            add(act["game"], now - act["startTs"], act["startTs"], now)
        out = []
        for g in games.values():
            g["averageSeconds"] = int(g["totalSeconds"] / g["sessions"]) if g["sessions"] else 0
            g["playingNow"] = (g["game"] == active_game)
            out.append(g)
        out.sort(key=lambda g: g["totalSeconds"], reverse=True)
        return {"ok": True, "games": out,
                "totalSeconds": sum(g["totalSeconds"] for g in out),
                "generatedAt": iso(now)}


def get_games():
    with lock:
        return {"ok": True, "games": dict(GAMES), "custom": sorted(CUSTOM_GAMES)}


def get_processes():
    names = set()
    for proc in psutil.process_iter(["name"]):
        try:
            name = (proc.info.get("name") or "").strip()
            if name.lower().endswith(".exe"):
                names.add(name)
        except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
            continue
    return {"ok": True, "processes": sorted(names, key=str.lower)}


def get_backup():
    with lock:
        custom_text = ""
        try:
            custom_text = CUSTOM_GAMES_FILE.read_text(encoding="utf-8")
        except OSError:
            pass
        return {"ok": True, "sessions": list(state["sessions"]), "settings": dict(settings),
                "custom_games": custom_text, "game_limits": dict(GAME_LIMITS)}


def set_autostart(enabled):
    if os.name != "nt":
        return {"ok": False, "error": "auto-start is Windows only"}
    link = startup_link()
    if link is None:
        return {"ok": False, "error": "could not find the Windows Startup folder"}
    try:
        if enabled:
            link.parent.mkdir(parents=True, exist_ok=True)
            script = ("$w = New-Object -ComObject WScript.Shell; $s = $w.CreateShortcut($env:VITAL_LINK); "
                      "$s.TargetPath = $env:VITAL_TARGET; $s.WorkingDirectory = $env:VITAL_DIR; $s.Save()")
            encoded = base64.b64encode(script.encode("utf-16-le")).decode("ascii")
            env = dict(os.environ, VITAL_LINK=str(link), VITAL_TARGET=str(Path(sys.executable).resolve() if FROZEN else ROOT / "start_vital.bat"), VITAL_DIR=str(ROOT))
            subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                            "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
                           env=env, timeout=20, creationflags=0x08000000)
            if not link.exists():
                return {"ok": False, "error": "shortcut was not created"}
        elif link.exists():
            link.unlink()
        return {"ok": True, "autostart": autostart_enabled()}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


def handle_post(path, body):
    now = time.time()
    if path == "/api/test-notification":
        notify("VITAL", "Notifications are working.")
        return {"ok": True}
    with lock:
        if path == "/api/settings":
            apply_settings(body)
            save_settings()
            return {"ok": True, "settings": dict(settings)}
        if path == "/api/reminder":
            kind = body.get("kind")
            if kind in rem["clocks"] and state["active"]:
                rem["clocks"][kind] = now
            return {"ok": True}
        if path == "/api/snooze":
            kind, minutes = body.get("kind"), body.get("minutes")
            if kind not in rem["clocks"]:
                return {"ok": False, "error": "unknown reminder kind"}
            if not isinstance(minutes, (int, float)) or not 1 <= minutes <= 120:
                return {"ok": False, "error": "minutes must be 1-120"}
            rem["snooze"][kind] = now + minutes * 60
            rem["clocks"][kind] = now
            return {"ok": True, "snoozed_until": int(rem["snooze"][kind] * 1000)}
        if path == "/api/games/add":
            exe = str(body.get("exe") or "").strip().lower()
            name = str(body.get("name") or "").strip()[:80]
            if not exe.endswith(".exe") or "/" in exe or "\\" in exe or len(exe) > 120:
                return {"ok": False, "error": "exe must be a plain .exe file name"}
            if not name:
                return {"ok": False, "error": "a display name is required"}
            GAMES[exe] = name
            CUSTOM_GAMES.add(exe)
            try:
                save_custom_games()
            except OSError as exc:
                return {"ok": False, "error": str(exc)}
            return {"ok": True, "games": dict(GAMES), "custom": sorted(CUSTOM_GAMES)}
        if path == "/api/games/remove":
            exe = str(body.get("exe") or "").strip().lower()
            if exe not in CUSTOM_GAMES:
                return {"ok": False, "error": "only games you added can be removed"}
            CUSTOM_GAMES.discard(exe)
            if exe in BASE_GAMES:
                GAMES[exe] = BASE_GAMES[exe]
            else:
                GAMES.pop(exe, None)
            try:
                save_custom_games()
            except OSError as exc:
                return {"ok": False, "error": str(exc)}
            return {"ok": True, "games": dict(GAMES), "custom": sorted(CUSTOM_GAMES)}
        if path == "/api/game-limits":
            game = str(body.get("game") or "").strip()[:80]
            minutes = body.get("minutes")
            if not game or not isinstance(minutes, (int, float)) or not 0 <= minutes <= 1440:
                return {"ok": False, "error": "game and minutes (0-1440) are required"}
            if int(minutes) == 0:
                GAME_LIMITS.pop(game, None)
            else:
                GAME_LIMITS[game] = int(minutes)
            save_game_limits()
            return {"ok": True, "game_limits": dict(GAME_LIMITS)}
        if path == "/api/restore":
            sessions = body.get("sessions")
            if sessions is not None:
                if not isinstance(sessions, list):
                    return {"ok": False, "error": "sessions must be a list"}
                state["sessions"] = [x for x in sessions if isinstance(x, dict)]
                save_state()
            if isinstance(body.get("settings"), dict):
                apply_settings(body["settings"])
                save_settings()
            if isinstance(body.get("game_limits"), dict):
                GAME_LIMITS.clear()
                for g, m in body["game_limits"].items():
                    if isinstance(m, (int, float)) and m > 0:
                        GAME_LIMITS[str(g)] = int(m)
                save_game_limits()
            return {"ok": True}
        if path == "/api/autostart":
            return set_autostart(bool(body.get("enabled")))
        if path == "/api/break":
            if state["active"]:
                start_break(now)
            return {"ok": True}
        if path in ("/api/session/delete", "/api/session/update"):
            started = body.get("startedAt")
            match = next((s for s in state["sessions"] if s.get("startedAt") == started), None)
            if match is None:
                return {"ok": False, "error": "session not found"}
            if path.endswith("delete"):
                state["sessions"].remove(match)
            else:
                minutes = body.get("minutes")
                if not isinstance(minutes, (int, float)) or not 1 <= minutes <= 1440:
                    return {"ok": False, "error": "minutes must be 1-1440"}
                match["seconds"] = int(minutes * 60)
                match["endedAt"] = iso(parse_iso(started) + match["seconds"])
            save_state()
            return {"ok": True}
    return None


# ---------------------------------------------------------------- web server
class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB_ROOT), **kwargs)

    def send_json(self, obj, status=200):
        payload = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")  # always load the newest website files
        super().end_headers()

    def host_ok(self):
        # Only answer requests addressed to 127.0.0.1 / localhost (blocks DNS-rebinding tricks)
        return self.headers.get("Host", "") in ALLOWED_HOSTS

    def do_GET(self):
        if not self.host_ok():
            return self.send_json({"ok": False, "error": "forbidden"}, 403)
        path = self.path.split("?", 1)[0]
        if path == "/api/status":
            return self.send_json(get_status())
        if path == "/api/sessions":
            return self.send_json(get_sessions())
        if path == "/api/game-stats":
            return self.send_json(get_game_stats())
        if path == "/api/games":
            return self.send_json(get_games())
        if path == "/api/processes":
            return self.send_json(get_processes())
        if path == "/api/game-limits":
            with lock:
                return self.send_json({"ok": True, "game_limits": dict(GAME_LIMITS)})
        if path == "/api/backup":
            return self.send_json(get_backup())
        if path == "/api/health":
            return self.send_json({"ok": True, "service": "VITAL Windows Game Detector", "version": VERSION})
        return super().do_GET()

    def do_POST(self):
        origin = self.headers.get("Origin")
        # The custom header makes browsers run a CORS check first, so other websites cannot call this API.
        if not self.host_ok() or self.headers.get("X-VITAL") != "1" or (origin and origin not in ALLOWED_ORIGINS):
            return self.send_json({"ok": False, "error": "forbidden"}, 403)
        try:
            length = int(self.headers.get("Content-Length") or 0)
            max_len = 5000000 if self.path.split("?", 1)[0] == "/api/restore" else 20000
            if length > max_len:
                return self.send_json({"ok": False, "error": "too large"}, 413)
            body = json.loads(self.rfile.read(length) or b"{}")
            if not isinstance(body, dict):
                raise ValueError
        except (ValueError, TypeError):
            return self.send_json({"ok": False, "error": "bad request"}, 400)
        result = handle_post(self.path.split("?", 1)[0], body)
        if result is None:
            return self.send_json({"ok": False, "error": "not found"}, 404)
        self.send_json(result)

    def log_message(self, fmt, *args):
        print("[VITAL] " + (fmt % args))


server = None  # global so the tray Quit menu can shut the server down


def start_tray():
    """Optional system-tray icon. Silently does nothing if pystray/Pillow are not installed."""
    try:
        import pystray
        from PIL import Image, ImageDraw
    except ImportError:
        print(" Tray icon unavailable (optional: pip install pystray Pillow) - console mode is fine.")
        return
    try:
        img = Image.new("RGB", (64, 64), (17, 18, 22))
        draw = ImageDraw.Draw(img)
        draw.ellipse((6, 6, 58, 58), fill=(239, 48, 56))
        draw.text((24, 20), "V", fill=(255, 255, 255))
        def open_dashboard(icon, item):
            webbrowser.open(f"http://{HOST}:{PORT}")
        def quit_vital(icon, item):
            icon.stop()
            if server is not None:
                threading.Thread(target=server.shutdown, daemon=True).start()
        icon = pystray.Icon("VITAL", img, "VITAL - Gaming Health Assistant",
                            menu=pystray.Menu(pystray.MenuItem("Open dashboard", open_dashboard),
                                              pystray.MenuItem("Quit", quit_vital)))
        threading.Thread(target=icon.run, daemon=True).start()
        print(" Tray icon started - you can close the dashboard tab; use the tray icon to reopen or quit.")
    except Exception as exc:
        print(f"[VITAL] tray icon failed to start: {exc}")


if __name__ == "__main__":
    os.chdir(ROOT)
    if FROZEN:
        import webbrowser
        threading.Timer(1.2, lambda: webbrowser.open("http://127.0.0.1:8765")).start()
    load_custom_games()
    load_settings()
    load_game_limits()
    load_state()
    print("=" * 56)
    print(" VITAL Windows Game Detector")
    print(" Website: http://127.0.0.1:8765")
    print(f" Watching for {len(GAMES)} game programs. Sessions are saved to:")
    print(f"   {DATA_FILE.name}")
    print(" Reminders pop up as Windows notifications while you play.")
    print(" Keep this window open (the website tab may be closed).")
    print(" Press Ctrl+C to stop.")
    print("=" * 56)
    threading.Thread(target=tracker_loop, daemon=True).start()
    start_tray()
    try:
        server = ThreadingHTTPServer((HOST, PORT), Handler)
        server.serve_forever()
    except OSError as exc:
        print(f"Could not start VITAL on port {PORT}: {exc}")
        print("Close another program using port 8765, then try again.")
        raise SystemExit(1)
    except KeyboardInterrupt:
        with lock:
            if state["active"]:
                finish_active()
        print("\nVITAL stopped.")
