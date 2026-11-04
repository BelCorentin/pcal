# pcal

Proton Calendar (share-link ICS, read-only) + an agent-writable calendar (secret gist), for the
terminal, agents, and a GNOME top-left panel widget.

- `pcal sync` — download feeds to `~/.cache/pcal/` (widget does this every 10 min)
- `pcal list [--days N]` — human agenda (agents: use this to read the calendar)
- `pcal json [--days N]` — what the widget renders
- `pcal add "Title" "2027-03-16 14:00" [--minutes 90 | --end ...] [--location] [--desc]` — agent calendar
  (all-day: `pcal add "Title" 2027-03-16`); prints the UID
- `pcal rm <uid>`
- `pcal agent-init` — once: create the secret gist + clone to `~/.local/share/pcal/agent`; prints the raw URL
  to subscribe to in Proton Calendar (Add calendar → From URL)

Secrets: `PROTON_CAL_ICS` in `~/.secrets.zsh` (parsed directly; GNOME Shell doesn't source it).
Anyone with that link or the gist URL can read the events — never commit either.

Widget popup: focus card (now / next / free until, Join button for Meet/Zoom/Teams links), then a
3-day time grid (hover = details strip, click = join) or a 7-day agenda (toggle in the header).
Duplicate room bookings of one meeting are merged; titles are stripped of room lists and URLs.

Install: `uv tool install -e .` · widget: `ln -s $PWD/extension ~/.local/share/gnome-shell/extensions/pcal@corentin`,
log out/in, `gnome-extensions enable pcal@corentin`. (Wayland only discovers a new extension at login:
`gnome-extensions enable` before that silently does nothing — that is why it stayed off on 2026-11-03.)
