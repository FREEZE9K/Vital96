# VITAL — Gaming Health Assistant

**Stay aware. Play better.**

VITAL automatically tracks how long you play PC games and reminds you to
take breaks, drink water, stretch, and rest your eyes — with Windows
pop-up reminders that work even while you're in-game.

![version](https://img.shields.io/badge/version-6.0-blue) ![platform](https://img.shields.io/badge/platform-Windows-lightgrey) ![license](https://img.shields.io/badge/license-MIT-green)

## Download & run (no Python needed)

1. Go to the **Releases** page of this repository and download `VITAL.exe`.
2. Put `VITAL.exe` in its own folder, e.g. `Desktop\VITAL`.
3. Double-click it. Your browser opens at http://127.0.0.1:8765 — that's it.

> **Windows SmartScreen:** on first run Windows may say "Windows protected
> your PC" because VITAL is a new, unsigned app. Click **More info → Run
> anyway**. This is normal for indie apps without a paid code-signing
> certificate.

Your gaming history is saved in `vital_sessions.json` **next to the exe** —
keep it when you update to a newer version, just replace the exe.

## What it does

- **Automatic game tracking** — detects games every 3 seconds; a session
  starts when a game opens and ends 30 seconds after it closes. Switching
  games starts a new session. Sessions under 60 seconds are ignored, and
  time AFK (no keyboard/mouse for 5 minutes) is not counted.
- **Games Played page** — every game you've played with total time, time
  today, time this week, session count, longest/average session, and last
  played, with a live "PLAYING NOW" marker.
- **Health reminders** — eye rest, water, stretch and break reminders as
  Windows notifications, plus late-night warnings and daily limits
  (total and per-game). Snooze, quiet hours, and a focus mode included.
- **Break screen & guided routines** — a full-screen break countdown, a
  guided 60-second stretch routine, and a 20-second eye-rest routine.
- **Stats** — week/month playtime charts, per-game and time-of-day
  breakdowns, calendar heatmap, streaks, badges, a weekly report, and a
  post-session recap with mood rating.
- **Your data stays yours** — edit/delete sessions, export CSV, and a
  full backup/restore in Settings.

## Supported games (out of the box)

VALORANT · League of Legends · Counter-Strike 2 · Dota 2 · Fortnite ·
Apex Legends · Overwatch 2 · Rocket League · Rainbow Six Siege · PUBG ·
Grand Theft Auto V · Genshin Impact · Elden Ring · Roblox

**Any other game:** open Settings → "My Games", pick it from the list of
programs running right now, give it a name, done. Or add a line to
`custom_games.txt` next to the exe:

```
mygame.exe = My Game Name
```

## Run from source (Python)

Requires Python 3.10+ on Windows.

```
py -m pip install -r requirements.txt
py helper.py
```

…or just double-click `start_vital.bat`. Then open
http://127.0.0.1:8765

## Build the .exe yourself

Double-click `build_exe.bat` (uses PyInstaller, see `VITAL.spec`).
Your single-file app appears as `dist\VITAL.exe`.

## Privacy

VITAL listens only on `127.0.0.1` (your own computer), stores everything
locally, and uploads nothing anywhere. There are no accounts, no ads,
and no tracking.

## License

MIT — see [LICENSE](LICENSE). Free to use, share, and modify with credit.

---

*VITAL is a wellness companion, not a medical device. Take breaks that
feel comfortable for you.*
