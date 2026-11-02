// pcal — top-left panel view of the Proton calendar (share-link ICS) + the agent calendar (secret gist).
// All logic lives in ~/.local/bin/pcal: `pcal json` reads the local cache (fast, every POLL_S),
// `pcal sync` downloads the feeds (every SYNC_S, and on the ↻ button).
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
const DAYS = 7;
const WIDTH = 420;
const PANEL_CHARS = 34;
const CAL_URL = 'https://calendar.proton.me';
const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const pad = n => String(n).padStart(2, '0');
const hm = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const sameDay = (a, b) => a.toDateString() === b.toDateString();
const short = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
// Proton puts room lists and meet links in SUMMARY/LOCATION; keep the readable head only
const clean = s => s.split(' @ ')[0].trim();

function label(text, style, props = {}) {
    const l = new St.Label({text: text ?? '', style_class: style, y_align: Clutter.ActorAlign.CENTER, ...props});
    l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return l;
}

function untilText(ms) {
    const m = Math.round(ms / 60000);
    if (m < 60)
        return `${m}m`;
    const h = Math.floor(m / 60);
    return m % 60 && h < 3 ? `${h}h${pad(m % 60)}` : `${h}h`;
}

export default class PcalExtension extends Extension {
    enable() {
        this._data = null;
        this._btn = new PanelMenu.Button(0.0, 'Proton Calendar', false);
        this._plabel = label('📅', 'pcal-panel');
        this._btn.add_child(this._plabel);

        this._root = new St.BoxLayout({vertical: true, style_class: 'pcal-root', style: `width: ${WIDTH}px;`});
        this._btn.menu.box.add_child(this._root);
        this._btn.menu.actor.add_style_class_name('pcal-menu');
        this._btn.menu.connect('open-state-changed', (_m, open) => {
            if (open)
                this._refresh();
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
            const out = await this._run(['json', '--days', String(DAYS)]);
            if (!this._btn)
                return;
            this._data = JSON.parse(out);
            this._error = null;
        } catch (e) {
            this._error = e.message;
        }
        if (this._btn) {
            this._renderPanel();
            if (this._btn.menu.isOpen || !this._rendered)
                this._renderMenu();
        }
    }

    _events() {
        return (this._data?.events ?? []).map(e => ({...e, s: new Date(e.start), e: new Date(e.end)}));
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
            text = `● ${short(clean(cur.summary), PANEL_CHARS)} · ends ${hm(cur.e)}`;
        else if (next && sameDay(next.s, now))
            text = `📅 ${hm(next.s)} ${short(clean(next.summary), PANEL_CHARS)} · in ${untilText(next.s - now)}`;
        else if (next)
            text = `📅 ${sameDay(next.s, new Date(now.getTime() + 86400000)) ? 'tmrw' : WEEKDAY[next.s.getDay()]} ${hm(next.s)} ${short(clean(next.summary), PANEL_CHARS - 8)}`;
        if (cur)
            this._plabel.add_style_class_name('pcal-panel-now');
        this._plabel.text = text;
    }

    _renderMenu() {
        this._rendered = true;
        this._root.destroy_all_children();
        const now = new Date();

        const head = new St.BoxLayout({style_class: 'pcal-header'});
        head.add_child(label(`${WEEKDAY[now.getDay()]} ${now.getDate()} ${MONTH[now.getMonth()]}`, 'pcal-title', {x_expand: true}));
        const synced = this._data?.synced ? new Date(this._data.synced * 1000) : null;
        head.add_child(label(synced ? `synced ${hm(synced)}` : 'not synced', 'pcal-sub'));
        const sync = new St.Button({label: '↻', style_class: 'pcal-btn', can_focus: true});
        sync.connect('clicked', () => this._sync());
        head.add_child(sync);
        const open = new St.Button({label: 'Open ↗', style_class: 'pcal-btn', can_focus: true});
        open.connect('clicked', () => {
            Gio.AppInfo.launch_default_for_uri(CAL_URL, null);
            this._btn.menu.close();
        });
        head.add_child(open);
        this._root.add_child(head);

        if (this._error) {
            this._root.add_child(label(`⚠ ${this._error}`, 'pcal-empty'));
            return;
        }
        const scroll = new St.ScrollView({style: 'max-height: 560px;', hscrollbar_policy: St.PolicyType.NEVER});
        const list = new St.BoxLayout({vertical: true});
        scroll.set_child(list);
        this._root.add_child(scroll);

        const evs = this._events();
        for (let i = 0; i < DAYS; i++) {
            const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
            const todays = evs.filter(e => sameDay(e.s, day) || (e.allday && e.s <= day && e.e > day));
            const name = i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : `${WEEKDAY[day.getDay()]} ${day.getDate()} ${MONTH[day.getMonth()]}`;
            list.add_child(label(name, `pcal-day${i === 0 ? ' pcal-day-today' : ''}`));
            if (!todays.length) {
                list.add_child(label('—', 'pcal-empty'));
                continue;
            }
            for (const e of todays) {
                const row = new St.BoxLayout({style_class: 'pcal-row', reactive: true, track_hover: true});
                const state = e.e <= now ? ' pcal-past' : e.s <= now ? ' pcal-now' : '';
                row.add_child(label(e.allday ? 'all day' : `${hm(e.s)}–${hm(e.e)}`, `pcal-time${state}`));
                const agent = e.cal === 'agent' ? ' pcal-agent' : '';
                const s = label(clean(e.summary) + (e.cal === 'agent' ? '  ·agent' : ''), `pcal-sum${state}${agent}`, {x_expand: true});
                row.add_child(s);
                list.add_child(row);
            }
        }
    }
}
