// pcal — top-left panel view of the Proton calendar (share-link ICS) + the agent calendar (secret gist).
// All logic lives in ~/.local/bin/pcal: `pcal json` reads the local cache (fast, every POLL_S),
// `pcal sync` downloads the feeds (every SYNC_S, and on the ↻ button).
//
// Popup = a "focus" card (what's on now / next, free time, one-click Join for Meet/Zoom links),
// then either a 3-day time grid (default) or a 7-day agenda list. Hovering an event in the grid
// shows its details in a fixed-height strip under it (no popovers, nothing resizes on hover);
// clicking it opens its call link if it has one.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

const PCAL = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'pcal']);
const POLL_S = 60;
const SYNC_S = 10 * 60;
const AGENDA_DAYS = 7;
const GRID_DAYS = 3;
const WIDTH = 560;
const HOUR_COL = 34;
const GRID_H = 400;     // target grid height; hour height adapts to the range shown
const GRID_PAD = 7;     // room above the first hour line for its label
const PANEL_CHARS = 34;
const CAL_URL = 'https://calendar.proton.me';
const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// soft, distinct hues; a recurring meeting always hashes to the same one
const HUES = ['#8ab4f8', '#f6a5c0', '#c3a6ff', '#f5c26b', '#7fd1ae', '#f28b82', '#9ad0f5', '#e6c07b'];
const AGENT_COLOR = '#6fd3c5';
const NOW_COLOR = '#ff6b6b';
const LINK_RE = /https?:\/\/[^\s;,)]*(?:meet\.google\.com|zoom\.us|teams\.microsoft\.com|teams\.live\.com|whereby\.com|meet\.jit\.si|webex\.com)[^\s;,)]*/i;
const ROOMS_RE = /\s+(?:Paris|Montreal|Menlo Park|San Francisco|New York|London|Seattle)\b[^;]*? - \d.*$/;

const pad = n => String(n).padStart(2, '0');
const hm = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const sameDay = (a, b) => a.toDateString() === b.toDateString();
const short = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const dayStart = (d, plus = 0) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + plus);

// Proton/Google put room lists, "[VC Enabled]" and meet links into SUMMARY; keep the readable head.
function cleanTitle(s) {
    let t = (s ?? '').replace(/https?:\/\/\S+/g, '').replace(/\[VC Enabled\]/gi, '');
    t = t.split(' @ ')[0].split(';')[0].replace(ROOMS_RE, '');
    t = t.replace(/[\s,|-]+$/, '').trim();
    return t || (s ?? '').trim() || '(no title)';
}

function hashColor(key) {
    let h = 0;
    for (const ch of key)
        h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return HUES[h % HUES.length];
}

function rgba(hex, a) {
    const n = parseInt(hex.slice(1), 16);
    return `rgba(${n >> 16 & 255},${n >> 8 & 255},${n & 255},${a})`;
}

function durText(ms) {
    const m = Math.max(0, Math.round(ms / 60000));
    if (m < 60)
        return `${m}m`;
    const h = Math.floor(m / 60);
    return m % 60 && h < 10 ? `${h}h${pad(m % 60)}` : `${h}h`;
}

function dayName(day, now) {
    if (sameDay(day, now))
        return 'Today';
    if (sameDay(day, dayStart(now, 1)))
        return 'Tomorrow';
    return `${WEEKDAY[day.getDay()]} ${day.getDate()}`;
}

function label(text, style, props = {}) {
    const l = new St.Label({text: text ?? '', style_class: style, y_align: Clutter.ActorAlign.CENTER, ...props});
    l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return l;
}

export default class PcalExtension extends Extension {
    enable() {
        this._data = null;
        this._view = 'grid';
        this._btn = new PanelMenu.Button(0.0, 'Proton Calendar', false);
        this._plabel = label('📅', 'pcal-panel');
        this._btn.add_child(this._plabel);

        this._root = new St.BoxLayout({vertical: true, style_class: 'pcal-root', style: `width: ${WIDTH}px;`});
        this._btn.menu.box.add_child(this._root);
        this._btn.menu.actor.add_style_class_name('pcal-menu');
        this._btn.menu.connect('open-state-changed', (_m, open) => {
            if (open) {
                this._renderMenu();
                this._refresh();
            }
        });
        // left box: index 1 = right after Activities / workspace indicator
        Main.panel.addToStatusArea(this.uuid, this._btn, 1, 'left');

        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, POLL_S, () => {
            this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
        this._syncTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, SYNC_S, () => {
            this._sync();
            return GLib.SOURCE_CONTINUE;
        });
        this._refresh();  // cache first, then the network
        this._sync();
    }

    disable() {
        for (const t of [this._timer, this._syncTimer])
            if (t)
                GLib.source_remove(t);
        this._btn?.destroy();
        this._timer = this._syncTimer = this._btn = this._plabel = this._root = this._data = null;
        this._detail = null;
    }

    _run(args) {
        return new Promise((resolve, reject) => {
            try {
                const p = Gio.Subprocess.new([PCAL, ...args],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
                p.communicate_utf8_async(null, null, (proc, res) => {
                    try {
                        const [, out, err] = proc.communicate_utf8_finish(res);
                        if (!proc.get_successful() && args[0] !== 'sync')
                            throw new Error((err || 'pcal failed').trim().split('\n').pop());
                        resolve(out);
                    } catch (e) {
                        reject(e);
                    }
                });
            } catch (e) {
                reject(e);
            }
        });
    }

    async _sync() {
        if (this._syncing)
            return;
        this._syncing = true;
        try {
            await this._run(['sync']);
        } catch (e) {
            // offline: keep showing the cache
        }
        this._syncing = false;
        await this._refresh();
    }

    async _refresh() {
        try {
            const out = await this._run(['json', '--days', String(AGENDA_DAYS)]);
            if (!this._btn)
                return;
            this._data = JSON.parse(out);
            this._error = null;
        } catch (e) {
            this._error = e.message;
        }
        if (this._btn) {
            this._renderPanel();
            if (this._btn.menu.isOpen)
                this._renderMenu();
        }
    }

    // normalised + de-duplicated (the same meeting booked in three rooms is one event)
    _events() {
        const seen = new Set();
        const out = [];
        for (const e of this._data?.events ?? []) {
            const title = cleanTitle(e.summary);
            const s = new Date(e.start), en = new Date(e.end);
            const norm = title.toLowerCase().replace(/[^a-z0-9]/g, '');
            const key = `${norm}|${+s}|${+en}`;
            if (seen.has(key))
                continue;
            seen.add(key);
            const link = `${e.summary ?? ''} ${e.location ?? ''}`.match(LINK_RE)?.[0] ?? null;
            let loc = e.location && !LINK_RE.test(e.location) ? e.location.trim() : null;
            if (loc && /^https?:/.test(loc))
                loc = null;
            out.push({
                s, e: en, allday: e.allday, title, link, loc, cal: e.cal, uid: e.uid,
                color: e.cal === 'agent' ? AGENT_COLOR : hashColor(norm),
            });
        }
        return out.sort((a, b) => a.s - b.s || a.e - b.e);
    }

    _renderPanel() {
        const now = new Date();
        const timed = this._events().filter(e => !e.allday && e.e > now);
        const cur = timed.find(e => e.s <= now);
        const next = timed.find(e => e.s > now);
        this._plabel.remove_style_class_name('pcal-panel-now');
        let text = '📅';
        if (this._error)
            text = '📅 ⚠';
        else if (cur)
            text = `● ${short(cur.title, PANEL_CHARS)} · ends ${hm(cur.e)}`;
        else if (next && sameDay(next.s, now))
            text = `📅 ${hm(next.s)} ${short(next.title, PANEL_CHARS)} · in ${durText(next.s - now)}`;
        else if (next)
            text = `📅 ${sameDay(next.s, dayStart(now, 1)) ? 'tmrw' : WEEKDAY[next.s.getDay()]} ${hm(next.s)} ${short(next.title, PANEL_CHARS - 8)}`;
        if (cur)
            this._plabel.add_style_class_name('pcal-panel-now');
        this._plabel.text = text;
    }

    // ------------------------------------------------------------ popup
    _renderMenu() {
        this._root.destroy_all_children();
        this._detail = null;
        const now = new Date();

        const head = new St.BoxLayout({style_class: 'pcal-header'});
        head.add_child(label(`${WEEKDAY[now.getDay()]} ${now.getDate()} ${MONTH[now.getMonth()]}`, 'pcal-title'));
        const synced = this._data?.synced ? new Date(this._data.synced * 1000) : null;
        head.add_child(label(synced ? `synced ${hm(synced)}` : 'not synced', 'pcal-sub', {x_expand: true}));
        const seg = new St.BoxLayout({style_class: 'pcal-seg'});
        for (const [id, text] of [['grid', '3 days'], ['list', 'Agenda']]) {
            const b = new St.Button({label: text, can_focus: true,
                style_class: `pcal-seg-btn${this._view === id ? ' pcal-seg-on' : ''}`});
            b.connect('clicked', () => {
                this._view = id;
                this._renderMenu();
            });
            seg.add_child(b);
        }
        head.add_child(seg);
        head.add_child(this._button('↻', () => this._sync()));
        head.add_child(this._button('Open ↗', () => this._open(CAL_URL)));
        this._root.add_child(head);

        if (this._error) {
            this._root.add_child(label(`⚠ ${this._error}`, 'pcal-empty'));
            return;
        }
        const evs = this._events();
        this._root.add_child(this._focusCard(evs, now));
        if (this._view === 'grid')
            this._renderGrid(evs, now);
        else
            this._renderList(evs, now);
    }

    _button(text, cb, extra = '') {
        const b = new St.Button({label: text, style_class: `pcal-btn ${extra}`, can_focus: true});
        b.connect('clicked', cb);
        return b;
    }

    _open(url) {
        try {
            Gio.AppInfo.launch_default_for_uri(url, null);
        } catch (e) {
            Main.notify('pcal', `Could not open ${url}`);
        }
        this._btn.menu.close();
    }

    // now / next / free-time summary, with a Join button when there's a call link
    _focusCard(evs, now) {
        const card = new St.BoxLayout({vertical: true, style_class: 'pcal-focus'});
        const timed = evs.filter(e => !e.allday && e.e > now);
        const cur = timed.filter(e => e.s <= now);
        const next = timed.find(e => e.s > now);

        const line = (tag, tagClass, e, sub) => {
            const row = new St.BoxLayout({style_class: 'pcal-focus-row'});
            row.add_child(label(tag, `pcal-tag ${tagClass}`));
            const txt = new St.BoxLayout({vertical: true, x_expand: true});
            txt.add_child(label(e.title, 'pcal-focus-title'));
            txt.add_child(label(sub, 'pcal-sub'));
            row.add_child(txt);
            if (e.link)
                row.add_child(this._button('Join', () => this._open(e.link), 'pcal-join'));
            return row;
        };

        for (const e of cur.slice(0, 2)) {
            card.add_child(line('NOW', 'pcal-tag-now', e,
                `${hm(e.s)}–${hm(e.e)} · ${durText(e.e - now)} left${e.loc ? ` · ${e.loc}` : ''}`));
            const track = new St.Widget({style_class: 'pcal-progress', x_expand: true});
            const frac = Math.min(1, Math.max(0, (now - e.s) / (e.e - e.s)));
            const fill = new St.Widget({style_class: 'pcal-progress-fill',
                width: Math.round((WIDTH - 24) * frac)});
            track.add_child(fill);
            card.add_child(track);
        }
        if (next) {
            const when = sameDay(next.s, now) ? `in ${durText(next.s - now)}`
                : `${dayName(dayStart(next.s), now)} ${hm(next.s)}`;
            card.add_child(line('NEXT', 'pcal-tag-next', next,
                `${when} · ${hm(next.s)}–${hm(next.e)}${next.loc ? ` · ${next.loc}` : ''}`));
        }
        // free time: only meaningful when nothing is running right now
        if (!cur.length) {
            const endOfDay = dayStart(now, 1);
            const until = next && next.s < endOfDay ? `Free until ${hm(next.s)} (${durText(next.s - now)})`
                : 'Free for the rest of the day';
            card.add_child(label(until, 'pcal-free'));
        }
        if (!cur.length && !next)
            card.add_child(label('Nothing scheduled this week', 'pcal-empty'));
        return card;
    }

    // ------------------------------------------------------------ 3-day grid
    _renderGrid(evs, now) {
        const days = [...Array(GRID_DAYS).keys()].map(i => dayStart(now, i));
        const end = dayStart(now, GRID_DAYS);
        const inGrid = evs.filter(e => e.e > days[0] && e.s < end);
        const timed = inGrid.filter(e => !e.allday);
        const colW = Math.floor((WIDTH - HOUR_COL) / GRID_DAYS);

        // hour range: 8–20 by default, stretched to fit the events and the current time
        let h0 = 8, h1 = 20;
        for (const e of timed) {
            const ds = dayStart(e.s);
            const sh = Math.max(0, (e.s - ds) / 3600000);
            const eh = Math.min(24, (e.e - ds) / 3600000);
            h0 = Math.min(h0, Math.floor(sh));
            h1 = Math.max(h1, sameDay(e.s, e.e) ? Math.ceil(eh) : 24);
        }
        h0 = Math.min(h0, now.getHours());
        h1 = Math.max(h1, Math.min(24, now.getHours() + 1));
        const HOUR_PX = Math.max(22, Math.min(34, Math.floor(GRID_H / (h1 - h0))));
        const height = (h1 - h0) * HOUR_PX;

        // day headers + all-day strip
        const heads = new St.BoxLayout({style: `padding-left: ${HOUR_COL}px;`});
        const allday = new St.BoxLayout({style: `padding-left: ${HOUR_COL}px;`});
        let anyAllday = false;
        for (const d of days) {
            const h = label(dayName(d, now), `pcal-colhead${sameDay(d, now) ? ' pcal-colhead-today' : ''}`,
                {width: colW});
            heads.add_child(h);
            const cell = new St.BoxLayout({vertical: true, width: colW, style: 'padding: 0 2px; spacing: 2px;'});
            for (const e of inGrid.filter(x => x.allday && x.s <= d && x.e > d)) {
                anyAllday = true;
                const chip = this._eventActor(e, `background-color: ${rgba(e.color, 0.28)};`
                    + ' border-radius: 5px; padding: 1px 6px;', true);
                cell.add_child(chip);
            }
            allday.add_child(cell);
        }
        this._root.add_child(heads);
        if (anyAllday)
            this._root.add_child(allday);

        // scrollable time grid
        const grid = new St.Widget({width: WIDTH, height: height + GRID_PAD * 2, style_class: 'pcal-grid'});
        for (let h = h0; h <= h1; h++) {
            const y = (h - h0) * HOUR_PX;
            if (h < h1) {
                const hl = new St.Label({text: pad(h), style_class: 'pcal-hour'});
                hl.set_position(0, GRID_PAD + y - 7);
                grid.add_child(hl);
            }
            const ln = new St.Widget({style_class: 'pcal-hline', width: WIDTH - HOUR_COL, height: 1});
            ln.set_position(HOUR_COL, GRID_PAD + y);
            grid.add_child(ln);
        }
        days.forEach((d, i) => {
            const x0 = HOUR_COL + i * colW;
            const vl = new St.Widget({style_class: 'pcal-vline', width: 1, height});
            vl.set_position(x0, GRID_PAD);
            grid.add_child(vl);
            if (sameDay(d, now)) {
                const tint = new St.Widget({style_class: 'pcal-today-tint', width: colW, height});
                tint.set_position(x0, GRID_PAD);
                grid.add_child(tint);
            }
            const dayEvs = timed.filter(e => e.e > d && e.s < dayStart(d, 1));
            for (const {ev, col, cols} of this._pack(dayEvs, d)) {
                const s = Math.max(ev.s, dayStart(d, 0)), en = Math.min(ev.e, dayStart(d, 1));
                const top = Math.max(0, ((s - d) / 3600000 - h0) * HOUR_PX);
                const bot = Math.min(height, ((en - d) / 3600000 - h0) * HOUR_PX);
                const w = Math.floor((colW - 4) / cols);
                const past = ev.e <= now;
                const a = this._eventActor(ev,
                    `background-color: ${rgba(ev.color, past ? 0.10 : 0.24)};`
                    + ` border: 1px solid ${rgba(ev.color, past ? 0.25 : 0.55)}; border-radius: 6px;`
                    + ' padding: 1px 5px;', false, bot - top < 30, past);
                a.set_position(x0 + 2 + col * w, GRID_PAD + Math.round(top) + 1);
                a.set_size(Math.max(8, w - 2), Math.max(14, Math.round(bot - top) - 2));
                grid.add_child(a);
            }
            if (sameDay(d, now) && now.getHours() >= h0 && now.getHours() < h1) {
                const y = Math.round((now.getHours() + now.getMinutes() / 60 - h0) * HOUR_PX);
                const nl = new St.Widget({style: `background-color: ${NOW_COLOR};`, width: colW, height: 2});
                nl.set_position(x0, GRID_PAD + y - 1);
                grid.add_child(nl);
                const dot = new St.Widget({style: `background-color: ${NOW_COLOR}; border-radius: 4px;`,
                    width: 8, height: 8});
                dot.set_position(x0 - 4, GRID_PAD + y - 4);
                grid.add_child(dot);
            }
        });

        if (height <= GRID_H + 40) {
            this._root.add_child(grid);
        } else {
            // only very long days (e.g. 00:00–24:00) need to scroll; start ~1h before now
            const scroll = new St.ScrollView({style: `max-height: ${GRID_H + 20}px;`,
                hscrollbar_policy: St.PolicyType.NEVER, overlay_scrollbars: true});
            const holder = new St.BoxLayout({vertical: true});  // ScrollView wants an StScrollable
            holder.add_child(grid);
            scroll.set_child(holder);
            this._root.add_child(scroll);
            const focusH = Math.max(h0, Math.min(now.getHours() - 1, h1 - 1));
            GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                if (scroll.get_stage())
                    scroll.vadjustment?.set_value((focusH - h0) * HOUR_PX);
                return GLib.SOURCE_REMOVE;
            });
        }

        this._detail = new St.BoxLayout({vertical: true, style_class: 'pcal-detail'});
        this._root.add_child(this._detail);
        this._showDetail(null);
    }

    // side-by-side columns for overlapping events (greedy interval colouring per cluster)
    _pack(evs) {
        const out = [];
        let cluster = [], cols = [], clusterEnd = 0;
        const flush = () => {
            for (const c of cluster)
                c.cols = cols.length;
            out.push(...cluster);
            cluster = [];
            cols = [];
        };
        for (const ev of [...evs].sort((a, b) => a.s - b.s || b.e - a.e)) {
            if (cluster.length && ev.s >= clusterEnd)
                flush();
            let col = cols.findIndex(end => end <= ev.s);
            if (col < 0) {
                col = cols.length;
                cols.push(0);
            }
            cols[col] = ev.e;
            cluster.push({ev, col, cols: 0});
            clusterEnd = Math.max(clusterEnd, +ev.e);
        }
        flush();
        return out;
    }

    _eventActor(ev, style, chip, compact = false, past = false) {
        const b = new St.Button({style, reactive: true, track_hover: true, can_focus: true,
            x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.FILL, clip_to_allocation: true});
        const box = new St.BoxLayout({vertical: !compact, x_expand: true, y_expand: true,
            y_align: Clutter.ActorAlign.START});
        const title = label(ev.title, `pcal-ev-title${past ? ' pcal-past' : ''}`, {x_expand: compact});
        box.add_child(title);
        if (!chip && !compact)
            box.add_child(label(`${hm(ev.s)}–${hm(ev.e)}`, 'pcal-ev-time'));
        b.set_child(box);
        b.connect('notify::hover', () => this._showDetail(b.hover ? ev : null));
        b.connect('clicked', () => (ev.link ? this._open(ev.link) : this._showDetail(ev)));
        return b;
    }

    // fixed-height strip: details of the hovered event, else a hint
    _showDetail(ev) {
        const d = this._detail;
        if (!d)
            return;
        d.destroy_all_children();
        if (!ev) {
            d.add_child(label('Hover an event for details · click to join its call', 'pcal-hint'));
            return;
        }
        const top = new St.BoxLayout({style: 'spacing: 8px;'});
        top.add_child(new St.Widget({width: 10, height: 10, y_align: Clutter.ActorAlign.CENTER,
            style: `background-color: ${ev.color}; border-radius: 5px;`}));
        top.add_child(label(ev.title, 'pcal-focus-title', {x_expand: true}));
        d.add_child(top);
        const when = ev.allday ? 'all day'
            : `${dayName(dayStart(ev.s), new Date())} · ${hm(ev.s)}–${hm(ev.e)} (${durText(ev.e - ev.s)})`;
        const bits = [when, ev.loc, ev.link ? '🎥 call link' : null, ev.cal === 'agent' ? 'agent calendar' : null];
        d.add_child(label(bits.filter(Boolean).join(' · '), 'pcal-sub'));
    }

    // ------------------------------------------------------------ agenda list
    _renderList(evs, now) {
        const scroll = new St.ScrollView({style: 'max-height: 520px;', hscrollbar_policy: St.PolicyType.NEVER,
            overlay_scrollbars: true});
        const list = new St.BoxLayout({vertical: true});
        scroll.set_child(list);
        this._root.add_child(scroll);
        for (let i = 0; i < AGENDA_DAYS; i++) {
            const day = dayStart(now, i);
            const todays = evs.filter(e => sameDay(e.s, day) || (e.allday && e.s <= day && e.e > day));
            const name = i < 2 ? dayName(day, now) : `${WEEKDAY[day.getDay()]} ${day.getDate()} ${MONTH[day.getMonth()]}`;
            list.add_child(label(name, `pcal-day${i === 0 ? ' pcal-day-today' : ''}`));
            if (!todays.length) {
                list.add_child(label('—', 'pcal-empty'));
                continue;
            }
            for (const e of todays) {
                const row = new St.BoxLayout({style_class: 'pcal-row', reactive: true, track_hover: true});
                const state = e.e <= now ? ' pcal-past' : e.s <= now ? ' pcal-now' : '';
                row.add_child(new St.Widget({width: 3, style: `background-color: ${e.color}; border-radius: 2px;`}));
                row.add_child(label(e.allday ? 'all day' : `${hm(e.s)}–${hm(e.e)}`, `pcal-time${state}`));
                row.add_child(label(e.title + (e.loc ? `  · ${e.loc}` : ''), `pcal-sum${state}`, {x_expand: true}));
                if (e.link && e.e > now)
                    row.add_child(this._button('Join', () => this._open(e.link), 'pcal-join'));
                list.add_child(row);
            }
        }
    }
}
