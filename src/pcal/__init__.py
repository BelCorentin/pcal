"""pcal — read Corentin's Proton calendar (share link) + an agent-writable calendar (secret gist).

Feeds are downloaded by `pcal sync` into ~/.cache/pcal/<name>.ics; every other read command works
from that cache, so the GNOME widget never blocks on the network.

Secrets: PROTON_CAL_ICS (share link, full view) is read from the environment, or parsed from
~/.secrets.zsh when absent (GNOME Shell does not source it). The agent calendar is a secret gist
cloned into ~/.local/share/pcal/agent; `pcal add/rm` edit agent.ics there, commit and push.
"""
import argparse
import datetime as dt
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.request
import uuid
from pathlib import Path
from zoneinfo import ZoneInfo

import icalendar
import recurring_ical_events

TZ = ZoneInfo("Europe/Paris")
HOME = Path.home()
CACHE = HOME / ".cache" / "pcal"
AGENT_DIR = HOME / ".local" / "share" / "pcal" / "agent"
AGENT_FILE = AGENT_DIR / "agent.ics"
CONFIG = HOME / ".config" / "pcal" / "config.json"  # {"agent_gist": "<id>"}
SECRETS = HOME / ".secrets.zsh"


def secret(name):
    if os.environ.get(name):
        return os.environ[name]
    if SECRETS.exists():
        m = re.search(rf"^export {name}=['\"]?([^'\"\n]+)", SECRETS.read_text(), re.M)
        if m:
            return m.group(1)
    return None


def config():
    return json.loads(CONFIG.read_text()) if CONFIG.exists() else {}


def feeds():
    """name -> url (None for the agent feed, read from its local clone)."""
    out = {}
    if url := secret("PROTON_CAL_ICS"):
        out["proton"] = url
    if AGENT_FILE.exists():
        out["agent"] = None
    return out


def atomic_write(path, data: bytes):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent)
    with os.fdopen(fd, "wb") as f:
        f.write(data)
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def sync(_args=None):
    ok = True
    for name, url in feeds().items():
        if url is None:
            continue
        try:
            with urllib.request.urlopen(url, timeout=30) as r:
                data = r.read()
            if b"BEGIN:VCALENDAR" not in data:
                raise ValueError("not an ICS payload")
            atomic_write(CACHE / f"{name}.ics", data)
        except Exception as e:  # keep the old cache on failure
            ok = False
            print(f"sync {name}: {e}", file=sys.stderr)
    if AGENT_DIR.joinpath(".git").exists():
        subprocess.run(["git", "-C", str(AGENT_DIR), "pull", "-q", "--rebase"], capture_output=True)
    return 0 if ok else 1


def load(name):
    path = AGENT_FILE if name == "agent" else CACHE / f"{name}.ics"
    return icalendar.Calendar.from_ical(path.read_bytes()) if path.exists() else None


def as_dt(v, end=False):
    if isinstance(v, dt.datetime):
        return (v if v.tzinfo else v.replace(tzinfo=TZ)).astimezone(TZ), False
    return dt.datetime.combine(v, dt.time(), TZ), True


def events(start, end):
    out = []
    for name in feeds():
        cal = load(name)
        if cal is None:
            continue
        for ev in recurring_ical_events.of(cal).between(start, end):
            s, allday = as_dt(ev["DTSTART"].dt)
            e = as_dt(ev["DTEND"].dt)[0] if "DTEND" in ev else s + (dt.timedelta(days=1) if allday else dt.timedelta(hours=1))
            out.append({
                "start": s.isoformat(), "end": e.isoformat(), "allday": allday,
                "summary": str(ev.get("SUMMARY", "(no title)")),
                "location": str(ev.get("LOCATION", "")) or None,
                "cal": name, "uid": str(ev.get("UID", "")),
            })
    out.sort(key=lambda x: (x["start"], not x["allday"]))
    return out


def window(days, past_today=True):
    now = dt.datetime.now(TZ)
    start = now.replace(hour=0, minute=0, second=0, microsecond=0) if past_today else now
    return start, start + dt.timedelta(days=days)


def cmd_json(args):
    s, e = window(args.days)
    mtime = max((p.stat().st_mtime for p in CACHE.glob("*.ics")), default=None)
    print(json.dumps({"now": dt.datetime.now(TZ).isoformat(), "synced": mtime, "events": events(s, e)}))


def cmd_list(args):
    s, e = window(args.days)
    day = None
    for ev in events(s, e):
        d = dt.datetime.fromisoformat(ev["start"])
        if d.date() != day:
            day = d.date()
            print(f"\n{d:%a %d %b}")
        t = "all day" if ev["allday"] else f"{d:%H:%M}–{dt.datetime.fromisoformat(ev['end']):%H:%M}"
        tag = " [agent]" if ev["cal"] == "agent" else ""
        loc = f" @ {ev['location']}" if ev["location"] else ""
        print(f"  {t:>11}  {ev['summary']}{loc}{tag}")


def parse_when(s):
    """'2027-03-16', '2027-03-16 14:00', 'today 15:00', 'tomorrow'."""
    s = s.strip()
    base = dt.date.today()
    for word, delta in (("today", 0), ("tomorrow", 1)):
        if s.startswith(word):
            s = (base + dt.timedelta(days=delta)).isoformat() + s[len(word):]
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
        return dt.date.fromisoformat(s)
    return dt.datetime.fromisoformat(s.replace(" ", "T")).replace(tzinfo=TZ)


def agent_cal():
    if AGENT_FILE.exists():
        return icalendar.Calendar.from_ical(AGENT_FILE.read_bytes())
    cal = icalendar.Calendar()
    cal.add("prodid", "-//pcal//agent//EN")
    cal.add("version", "2.0")
    cal.add("x-wr-calname", "Agent")
    return cal


def agent_save(cal, msg):
    if not AGENT_DIR.joinpath(".git").exists():
        sys.exit("agent calendar not set up: run `pcal agent-init`")
    atomic_write(AGENT_FILE, cal.to_ical())
    os.chmod(AGENT_FILE, 0o644)
    g = ["git", "-C", str(AGENT_DIR)]
    subprocess.run(g + ["add", "agent.ics"], check=True)
    subprocess.run(g + ["commit", "-qm", msg], check=True)
    r = subprocess.run(g + ["push", "-q"], capture_output=True, text=True)
    if r.returncode:
        print(f"push failed (kept locally): {r.stderr.strip()}", file=sys.stderr)


def cmd_add(args):
    start = parse_when(args.start)
    ev = icalendar.Event()
    uid = f"{uuid.uuid4()}@pcal"
    ev.add("uid", uid)
    ev.add("dtstamp", dt.datetime.now(dt.timezone.utc))
    ev.add("summary", args.title)
    if isinstance(start, dt.datetime):
        end = parse_when(args.end) if args.end else start + dt.timedelta(minutes=args.minutes)
    else:
        end = (parse_when(args.end) if args.end else start) + dt.timedelta(days=1)
    ev.add("dtstart", start)
    ev.add("dtend", end)
    if args.location:
        ev.add("location", args.location)
    if args.desc:
        ev.add("description", args.desc)
    cal = agent_cal()
    cal.add_component(ev)
    agent_save(cal, f"add: {args.title}")
    print(uid)


def cmd_rm(args):
    cal = agent_cal()
    keep = [c for c in cal.subcomponents if not (c.name == "VEVENT" and str(c.get("UID")) == args.uid)]
    if len(keep) == len(cal.subcomponents):
        sys.exit(f"no agent event with uid {args.uid}")
    cal.subcomponents[:] = keep
    agent_save(cal, f"rm: {args.uid}")


def cmd_agent_init(args):
    """Create the secret gist (once) and clone it; prints the URL to subscribe to in Proton."""
    cfg = config()
    if not cfg.get("agent_gist"):
        AGENT_DIR.parent.mkdir(parents=True, exist_ok=True)
        seed = AGENT_DIR.parent / "agent.ics"
        seed.write_bytes(agent_cal().to_ical())
        url = subprocess.run(["gh", "gist", "create", "-d", "pcal agent calendar", str(seed)],
                             check=True, capture_output=True, text=True).stdout.strip()
        seed.unlink()
        cfg["agent_gist"] = url.rstrip("/").split("/")[-1]
        CONFIG.parent.mkdir(parents=True, exist_ok=True)
        CONFIG.write_text(json.dumps(cfg))
    if not AGENT_DIR.joinpath(".git").exists():
        subprocess.run(["gh", "gist", "clone", cfg["agent_gist"], str(AGENT_DIR)], check=True, capture_output=True)
    user = subprocess.run(["gh", "api", "user", "-q", ".login"], capture_output=True, text=True).stdout.strip()
    print(f"https://gist.githubusercontent.com/{user}/{cfg['agent_gist']}/raw/agent.ics")


def main():
    p = argparse.ArgumentParser(prog="pcal", description=__doc__.splitlines()[0])
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("sync").set_defaults(f=sync)
    for name, f, d in (("json", cmd_json, 7), ("list", cmd_list, 7)):
        q = sub.add_parser(name)
        q.add_argument("--days", type=int, default=d)
        q.set_defaults(f=f)
    a = sub.add_parser("add", help="add an event to the agent calendar")
    a.add_argument("title")
    a.add_argument("start", help="YYYY-MM-DD (all day) or 'YYYY-MM-DD HH:MM', 'today 15:00', 'tomorrow'")
    a.add_argument("--end")
    a.add_argument("--minutes", type=int, default=60)
    a.add_argument("--location")
    a.add_argument("--desc")
    a.set_defaults(f=cmd_add)
    r = sub.add_parser("rm", help="remove an agent event by UID")
    r.add_argument("uid")
    r.set_defaults(f=cmd_rm)
    sub.add_parser("agent-init").set_defaults(f=cmd_agent_init)
    args = p.parse_args()
    sys.exit(args.f(args) or 0)
