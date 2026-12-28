/* Room Radar: a sidebar panel that shows who is in which room, on top of Bermuda.
 *
 * Plain web component, no build step, nothing loaded from the internet. It talks to the integration's own
 * room_radar/... WebSocket commands, and never to Bermuda directly.
 */

// The whole file runs inside a function. Home Assistant can load a panel's script a second time in the same page (after an
// update, or when Room Radar is set up again). If the panel is already defined, the second run stops here.
(() => {
if (customElements.get("room-radar-panel")) return;

const SELF = document.currentScript?.src || "";
const LOADED_VERSION = SELF.includes("?") ? new URLSearchParams(SELF.slice(SELF.indexOf("?"))).get("v") || "" : "";
const LIVE_MS = 2000; // how often to ask who is where
const SAMPLE_MS = 1500; // how often the wizard asks for new signals
const MEASURE_MIN_MS = 20000; // a measurement takes at least this long,
const MEASURE_MAX_MS = 60000; // at most this long,
const MEASURE_WANT = 12; // and stops in between once it has this many signals
const MEASURE_NEED = 5; // with fewer than this it failed
const CHECK_MAX_MS = 45000; // Bermuda smooths distances, so a room change takes a while to show
const WEAK_WIFI = -75;
const MAX_PICTURE = 2400; // pixels; larger pictures are made smaller before uploading
const ROOM_HEIGHT = 2.5; // metres; the same defaults as in const.py
const PROXY_HEIGHT = 1;
const PHONE_HEIGHT = 1;
const PIN_MS = 60000;
const FLOOR_THICKNESS = 0.3;
const VIEW_KEY = "room-radar-3d"; // each device remembers which view it had
const COLORS = ["#2f7fd6", "#d9622b", "#2a9d62", "#a04fc4", "#c2366b", "#0f8f9c", "#8a6d1f", "#5a63d8"];

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const metres = (v) => (v == null ? "–" : `${v < 10 ? v.toFixed(1) : Math.round(v)} m`);
const signed = (v) => (v > 0 ? `+${v}` : v < 0 ? `−${Math.abs(v)}` : "0");
const median = (list) => {
  const s = [...list].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const spread = (list) => {
  const s = [...list].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) * 0.8)] - s[Math.floor((s.length - 1) * 0.2)];
};
const ago = (s) => (s == null ? "not heard" : s < 90 ? `${Math.round(s)} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`);
const lasted = (s) => (s < 3600 ? `${Math.max(1, Math.round(s / 60))} min` : s < 172800 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} days`);
const wifiWord = (v) => (v >= -60 ? "strong" : v >= -70 ? "good" : v >= WEAK_WIFI ? "fair" : "weak");
const short = (name) => name.replace(/(['’]s)?\s+(phone|iphone|mobile|watch)$/i, "") || name; // "Alex's Phone" is Alex on the plan
const initials = (name) => short(name).trim().split(/\s+/).slice(0, 2).map((w) => w[0] || "").join("").toUpperCase() || "?";
const newId = () => Math.random().toString(36).slice(2, 10);

/* Traces the walls around a tapped spot in a plan picture. rgba is the picture's pixels. Returns corners in pixels,
   or null if the spot isn't walled in. Doorways up to 2 * reach pixels wide are treated as closed. */
function traceRoom(rgba, w, h, sx, sy, reach) {
  const n = w * h, dark = new Uint8Array(n);
  for (let i = 0; i < n; i++) dark[i] = rgba[i * 4 + 3] > 128 && rgba[i * 4] * 3 + rgba[i * 4 + 1] * 6 + rgba[i * 4 + 2] < 1800 ? 1 : 0;
  // How far each pixel is from the nearest pixel that is set (chessboard distance, two sweeps).
  const away = (set) => {
    const d = new Uint16Array(n).fill(60000);
    for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i++) d[i] = set[i] ? 0 : Math.min(d[i], 1 + Math.min(x ? d[i - 1] : 60000, y ? d[i - w] : 60000, x && y ? d[i - w - 1] : 60000, y && x < w - 1 ? d[i - w + 1] : 60000));
    for (let y = h - 1, i = n - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--, i--) d[i] = Math.min(d[i], 1 + Math.min(x < w - 1 ? d[i + 1] : 60000, y < h - 1 ? d[i + w] : 60000, x < w - 1 && y < h - 1 ? d[i + w + 1] : 60000, y < h - 1 && x ? d[i + w - 1] : 60000));
    return d;
  };
  // Lettering is small blobs on their own. Walls, windows and doors are all joined up and much longer.
  const wall = Uint8Array.from(dark), done = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (!dark[i] || done[i]) continue;
    const stack = [i], blob = [];
    let x1 = w, x2 = 0, y1 = h, y2 = 0;
    done[i] = 1;
    while (stack.length) {
      const k = stack.pop(), x = k % w, y = (k / w) | 0;
      blob.push(k);
      x1 = Math.min(x1, x); x2 = Math.max(x2, x); y1 = Math.min(y1, y); y2 = Math.max(y2, y);
      for (const step of [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1]) {
        const j = k + step;
        if (j >= 0 && j < n && dark[j] && !done[j] && Math.abs((j % w) - x) < 2) { done[j] = 1; stack.push(j); }
      }
    }
    if (Math.max(x2 - x1, y2 - y1) < reach) for (const k of blob) wall[k] = 0;
  }
  const clear = away(wall);
  const fill = (open, from) => {
    const seen = new Uint8Array(n), stack = [from];
    let size = 0, edge = false;
    seen[from] = 1;
    while (stack.length) {
      const i = stack.pop(), x = i % w;
      size++;
      if (x === 0 || x === w - 1 || i < w || i >= n - w) edge = true;
      for (const j of [x ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) if (j >= 0 && j < n && !seen[j] && open[j]) { seen[j] = 1; stack.push(j); }
    }
    return { seen, size, edge };
  };
  const start = sy * w + sx, tries = [];
  for (let step = 0; step <= 8; step++) {
    const gap = Math.round((reach * step) / 8);
    if (clear[start] <= gap) break;
    const got = fill(clear.map((d) => (d > gap ? 1 : 0)), start);
    tries.push({ ...got, gap });
  }
  // Closing doorways a little further suddenly loses the rest of the house: stop just after the last such drop.
  let cutAt = 0;
  for (let i = 1; i < tries.length; i++) if (tries[i].size < tries[i - 1].size * 0.7) cutAt = i;
  const best = tries[cutAt] && !tries[cutAt].edge ? tries[cutAt] : null;
  if (!best || best.size < reach * reach / 4) return null;
  // Grow back what closing the doorways took off the edges.
  const near = away(best.seen), mask = Uint8Array.from(near, (d, i) => (d <= best.gap && !wall[i] ? 1 : 0));
  const found = outline(mask, w, h, Math.max(3, reach / 7));
  if (!found) return null;
  // What is left of the dark parts after shaving their edges is solid wall, not the thin lines of furniture and doors.
  const thick = Math.max(1, Math.round(reach / 18)), solid = away(dark.map((v) => 1 - v)).map((d) => (d > thick ? 1 : 0));
  return straighten(found, reach, solid, w);
}

/* Prefers long straight walls: dents left by furniture and door swings are filled and tiny bumps trimmed, as long
   as no solid wall is swallowed, so that bay windows and real steps stay. */
function straighten(corners, reach, solid, w) {
  const slack = Math.max(3, reach / 7) * 1.5;
  const area = (q) => Math.abs(q.reduce((sum, a, i) => { const b = q[(i + 1) % q.length]; return sum + a[0] * b[1] - b[0] * a[1]; }, 0)) / 2;
  const inside = ([x, y], q) => {
    let yes = false;
    for (let i = 0; i < q.length; i++) {
      const [x1, y1] = q[i], [x2, y2] = q[(i + 1) % q.length];
      if ((y1 > y) !== (y2 > y) && x < ((x2 - x1) * (y - y1)) / (y2 - y1) + x1) yes = !yes;
    }
    return yes;
  };
  const onEdge = ([x, y], q) => q.some((a, i) => {
    const b = q[(i + 1) % q.length], dx = b[0] - a[0], dy = b[1] - a[1];
    const t = clamp(((x - a[0]) * dx + (y - a[1]) * dy) / (dx * dx + dy * dy || 1), 0, 1);
    return Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy) <= slack;
  });
  const side = (p, q, r) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  const cross = (a, b, c, d) => side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;
  const simple = (q) => q.every((a, i) => q.every((c, j) => j <= i + 1 || (i === 0 && j === q.length - 1) || !cross(a, q[i + 1], c, q[(j + 1) % q.length])));
  const swallowsWall = (q, old) => {
    const xs = q.map((p) => p[0]), ys = q.map((p) => p[1]);
    let added = 0, wall = 0;
    for (let y = Math.floor(Math.min(...ys)); y <= Math.max(...ys); y++) {
      for (let x = Math.floor(Math.min(...xs)); x <= Math.max(...xs); x++) {
        if (inside([x, y], q) && !inside([x, y], old)) { added++; wall += solid[y * w + x] || 0; }
      }
    }
    return wall > added * 0.03;
  };
  // Tries to replace a run of corners with one right angle, or with nothing, biggest runs first.
  const simpler = (p) => {
    const n = p.length, was = area(p);
    for (let k = Math.min(10, n - 2); k >= 1; k--) {
      for (let i = 0; i < n; i++) {
        const at = (j) => p[(i + j) % n], a = at(0), b = at(k + 1), gone = [], rest = [];
        for (let j = 1; j <= k; j++) gone.push(at(j));
        for (let j = k + 1; j <= n; j++) rest.push(at(j));
        const tries = [];
        for (const axis of [0, 1]) {
          if (Math.abs(a[axis] - b[axis]) > slack) continue;
          const level = Math.round((a[axis] + b[axis]) / 2), a2 = [...a], b2 = [...b];
          a2[axis] = b2[axis] = level;
          tries.push([a2, b2, []]);
        }
        if (k >= 2) tries.push([a, b, [[a[0], b[1]]]], [a, b, [[b[0], a[1]]]]);
        for (const [a2, b2, turn] of tries) {
          const q = [b2, ...rest.slice(1, -1), a2, ...turn];
          if (q.length < 4 || q.length >= n || !simple(q)) continue;
          const more = area(q) - was; // a dent of up to about 2 m², or a bump too small to be a bay
          const fits = more > 0 ? more <= reach * reach * 5.5 && gone.every((g) => inside(g, q) || onEdge(g, q))
            : -more <= reach * reach && gone.every((g) => !inside(g, q) || onEdge(g, q));
          if (fits && !swallowsWall(q, p)) return q;
        }
      }
    }
    return null;
  };
  let points = corners, next;
  while ((next = simpler(points))) points = next;
  return points;
}

/* The outer edge of a blob of pixels as a few corners, with nearly level and upright walls made so. */
function outline(mask, w, h, slack) {
  const first = mask.indexOf(1);
  if (first < 0) return null;
  const at = (x, y) => x >= 0 && y >= 0 && x < w && y < h && mask[y * w + x];
  const around = [[-1, 0], [-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1]];
  const path = [];
  let x = first % w, y = (first / w) | 0, from = 0;
  const x0 = x, y0 = y;
  for (let guard = 0; guard < 8 * (w + h) * 4; guard++) {
    path.push([x, y]);
    let k = 0;
    for (; k < 8; k++) if (at(x + around[(from + k) % 8][0], y + around[(from + k) % 8][1])) break;
    if (k === 8) return null;
    const dir = (from + k) % 8;
    x += around[dir][0]; y += around[dir][1];
    from = (dir + 5) % 8;
    if (x === x0 && y === y0) break;
  }
  const simplify = (pts) => {
    const [a, b] = [pts[0], pts[pts.length - 1]], len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    let most = 0, where = 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const d = Math.abs((b[0] - a[0]) * (a[1] - pts[i][1]) - (a[0] - pts[i][0]) * (b[1] - a[1])) / len;
      if (d > most) { most = d; where = i; }
    }
    return most > slack ? [...simplify(pts.slice(0, where + 1)).slice(0, -1), ...simplify(pts.slice(where))] : [a, b];
  };
  let far = 0;
  path.forEach((p, i) => { if (Math.hypot(p[0] - x0, p[1] - y0) > Math.hypot(path[far][0] - x0, path[far][1] - y0)) far = i; });
  let pts = [...simplify(path.slice(0, far + 1)).slice(0, -1), ...simplify([...path.slice(far), path[0]]).slice(0, -1)];
  // Short stubs are where a wall meets a corner; drop the corner that changes the shape least.
  for (;;) {
    let drop = -1, least = slack * slack * 2;
    for (let i = 0; i < pts.length && pts.length > 4; i++) {
      const a = pts[(i + pts.length - 1) % pts.length], b = pts[i], c = pts[(i + 1) % pts.length];
      const area = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) / 2;
      if (area < least) { least = area; drop = i; }
    }
    if (drop < 0) break;
    pts.splice(drop, 1);
  }
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    for (const axis of [0, 1]) if (Math.abs(a[axis] - b[axis]) < Math.abs(a[1 - axis] - b[1 - axis]) * 0.15) a[axis] = b[axis] = Math.round((a[axis] + b[axis]) / 2);
  }
  return pts.length >= 3 && pts.length <= 40 ? pts : null;
}

const WALL_M = 0.45; // gaps between rooms up to this wide are drawn as wall
// What a room can be painted. Nothing is painted until somebody picks.
const CONF_REACH = 2.5; // metres round a pin that it says something about
const pinColour = (score) => (score == null ? "#8a8a8a" : `hsl(${Math.round(score * 120)},75%,42%)`); // red to green
const ROOM_COLOURS = [["#d9534f", "Red"], ["#f0883e", "Orange"], ["#e3b92c", "Yellow"], ["#4caf6d", "Green"], ["#26a69a", "Teal"], ["#3f8fd2", "Blue"], ["#8e6bbf", "Purple"], ["#d9679d", "Pink"], ["#8d6e63", "Brown"], ["#8a949e", "Grey"]];
const LOOKS = { picture: "Your picture", light: "Light", dark: "Dark", blueprint: "Blueprint" };
// In 3D: the floor, the wall faces, the walls and their edges, what is behind it all, and how much of a room colour shows.
const LOOK_3D = {
  light: ["rgba(255,255,255,.92)", "rgba(40,40,40,.08)", "rgba(40,40,40,.85)", "#eef2f6", 0.35],
  dark: ["rgba(46,52,61,.92)", "rgba(200,214,230,.07)", "rgba(139,153,168,.85)", "#111418", 0.45],
  blueprint: ["rgba(28,82,148,.92)", "rgba(255,255,255,.07)", "rgba(214,232,255,.85)", "#0e2f57", 0.45],
};

/* Icons drawn for Room Radar: 24 by 24, lines only. */
const ICONS = {
  menu: "M4 7h16M4 12h16M4 17h16",
  live: "M12 21s7-6.2 7-11.5A7 7 0 0 0 5 9.500C5 14.800 12 21 12 21zM12 12a2.500 2.500 0 1 0 0-5 2.500 2.500 0 0 0 0 5z",
  plan: "M4 4h16v16H4zM4 11h8M12 4v10M12 18v2M16 14h4",
  proxy: "M12 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM7.800 16.200a6 6 0 0 1 0-8.400M16.200 7.800a6 6 0 0 1 0 8.400M5 19a10 10 0 0 1 0-14M19 5a10 10 0 0 1 0 14",
  tune: "M5 4v7M5 15v5M12 4v3M12 11v9M19 4v9M19 17v3M3 13h4M10 9h4M17 15h4",
  trash: "M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13",
  edit: "M4 20h4L19 9l-4-4L4 16z",
  check: "M5 13l4 4L19 7",
  cross: "M6 6l12 12M18 6L6 18",
  warn: "M12 4L2.500 20h19zM12 10v4M12 17v.5",
  upload: "M12 16V4M7 9l5-5 5 5M4 16v4h16v-4",
  ruler: "M3 15L15 3l6 6L9 21zM8 10l2 2M11 7l2 2M5 13l2 2",
  grip: "M9 5v.1M15 5v.1M9 12v.1M15 12v.1M9 19v.1M15 19v.1",
  layers: "M12 4l9 5-9 5-9-5zM3 14l9 5 9-5",
  plus: "M12 5v14M5 12h14",
  minus: "M5 12h14",
  up: "M12 19V5M6 11l6-6 6 6",
  down: "M12 5v14M6 13l6 6 6-6",
  room: "M5 5h14v14H5zM5 5v.1M19 5v.1M19 19v.1M5 19v.1",
};
const icon = (name) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONS[name]}"/></svg>`;

const TABS = [["live", "Live", "live"], ["plans", "Floor plans", "plan"], ["proxies", "Proxies", "proxy"], ["calibrate", "Calibration", "tune"]];

const FIRST_VIEW = { yaw: -0.5, pitch: 0.75, zoom: 1, dx: 0, dy: 0 }; // radians; a pitch of 0 looks from the side; dx and dy slide the view

class RoomRadarPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._tab = "live";
    this._live = { people: [], proxies: [] };
    this._images = {}; // picture name -> blob URL (or a promise of one)
    this._open = new Set(); // people whose distances are unfolded
    this._floor = null; // the floor in the editor
    this._mode = "scale";
    this._draft = null; // what is being drawn
    this._tracing = false; // tapping the plan traces the walls round that spot
    this._corner = null; // the corner of the chosen room that was tapped
    this._wizard = null;
    this._showHidden = false;
    this._ranging = false; // whether distances are drawn on the plans,
    this._rangeFor = null; // and whose
    this._rangeLines = false; // as lines to the person, not circles
    this._rangeHere = false; // from the proxies on the person's floor only
    this._pinList = [];
    this._aligning = null; // what the Align plans page is changing
    try { this._is3d = localStorage.getItem(VIEW_KEY) === "1"; } catch { this._is3d = false; }
    this._cam = { ...FIRST_VIEW }; // where the 3D view is seen from
    this._only = null; // the one floor shown in 3D, or null for all
    this._ink = {}; // picture name -> its lines on a see-through background, for 3D
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first && this.isConnected) this._start();
  }
  get hass() { return this._hass; }
  set narrow(v) { this._narrow = v; this.toggleAttribute("narrow", !!v); }
  set panel(v) { this._panel = v; }
  set route(v) { this._route = v; }

  connectedCallback() {
    if (!this._built) this._build();
    if (this._hass) this._start();
  }

  disconnectedCallback() {
    clearTimeout(this._timer);
    this._timer = null;
    this._running = false;
    this._stopMeasuring();
    document.removeEventListener("visibilitychange", this._onVisible);
    for (const url of Object.values(this._images)) if (typeof url === "string") URL.revokeObjectURL(url);
    this._images = {};
    this._ink = {};
    this._closeStage();
  }

  get _admin() { return !!this._hass?.user?.is_admin; }
  _ws(type, fields = {}) { return this._hass.callWS({ type: `room_radar/${type}`, ...fields }); }

  async _start() {
    if (this._running) return;
    this._running = true;
    this._onVisible = () => { if (!document.hidden) this._poll(); };
    document.addEventListener("visibilitychange", this._onVisible);
    await this._loadConfig();
    this._poll();
  }

  async _loadConfig() {
    try {
      this._config = await this._ws("config");
      this._error = null;
      if (!this._config.floors.some((f) => f.id === this._floor)) this._floor = this._config.floors[0]?.id ?? null;
    } catch (err) {
      this._error = err?.message || "Room Radar did not answer.";
    }
    this._render();
  }

  async _poll() {
    clearTimeout(this._timer);
    if (!this._running || document.hidden) return;
    try {
      const live = await this._ws("live");
      if (!this._running) return;
      const recovered = this._offline || !this._config;
      this._offline = false;
      this._live = live;
      if (recovered) await this._loadConfig();
      else if (live.bermuda !== this._config.bermuda) { this._config.bermuda = live.bermuda; this._render(); }
      else if (!this._hadLive) { this._hadLive = true; this._render(); } // the first readings also say which proxies there are
      else this._renderLive();
    } catch {
      // Home Assistant is restarting, or the connection is gone. Say so, since the plan would otherwise look current.
      if (this._running && !this._offline) { this._offline = true; this._renderNotice(); }
    }
    clearTimeout(this._timer);
    if (this._running) this._timer = setTimeout(() => this._poll(), LIVE_MS);
  }

  /* Names and lookups */

  _area(id) { return this._config.areas.find((a) => a.id === id); }
  _areaName(id) { return this._area(id)?.name || "Unknown room"; }
  _plan(floor) { return this._config.plans[floor]; }
  _proxy(id) { return this._live.proxies.find((p) => p.id === id); }
  _proxyName(id) { return this._proxy(id)?.name || "A removed proxy"; }
  /* The floors as the Live page shows them: as arranged there, else the top floor first, as in the house. */
  _shownFloors() {
    const order = this._config.layout.order, at = (f) => (order.includes(f.id) ? order.indexOf(f.id) : order.length);
    return [...this._config.floors].reverse().sort((a, b) => at(a) - at(b));
  }
  _visible() { return this._live.people.filter((p) => !p.hidden); }
  _color(id) {
    const ids = this._live.people.map((p) => p.id).sort();
    return COLORS[Math.max(0, ids.indexOf(id)) % COLORS.length];
  }

  /* The page */

  _build() {
    this._built = true;
    this.shadowRoot.innerHTML = `<style>${CSS}</style>
      <header><button class="menu" data-act="menu" aria-label="Open the sidebar">${icon("menu")}</button><h1>Room Radar</h1>
      <nav role="tablist"></nav></header>
      <div id="notice"></div><main></main><div id="toast" role="status"></div><dialog></dialog>`;
    this._main = this.shadowRoot.querySelector("main");
    this._dialog = this.shadowRoot.querySelector("dialog");
    this.shadowRoot.addEventListener("click", (e) => this._click(e));
    this.shadowRoot.addEventListener("change", (e) => this._change(e));
    this.shadowRoot.addEventListener("submit", (e) => { e.preventDefault(); this._submit(e.target); });
    this._main.addEventListener("pointerdown", (e) => this._pointerDown(e));
    this._main.addEventListener("pointermove", (e) => this._pointerMove(e));
    this._main.addEventListener("pointerup", (e) => this._pointerUp(e));
    this._main.addEventListener("pointercancel", () => { this._drag = null; this._drawEditor(); });
    this._main.addEventListener("keydown", (e) => this._key(e));
    this._main.addEventListener("input", (e) => this._input(e));
    for (const type of ["dragover", "drop"]) {
      this._main.addEventListener(type, (e) => {
        if (!e.target.closest?.(".drop")) return;
        e.preventDefault();
        if (type === "drop" && e.dataTransfer.files[0]) this._upload(e.dataTransfer.files[0]);
      });
    }
  }

  _render() {
    this._closeStage();
    const tabs = this._admin ? TABS : TABS.filter(([id]) => id === "live" || id === "proxies");
    if (!tabs.some(([id]) => id === this._tab)) this._tab = "live";
    this.shadowRoot.querySelector("nav").innerHTML = tabs
      .map(([id, name, ic]) => `<button role="tab" aria-selected="${id === this._tab}" data-act="tab" data-id="${id}">${icon(ic)}<span>${name}</span></button>`)
      .join("");
    this._renderNotice();
    if (!this._config) {
      this._main.innerHTML = this._error ? `<div class="empty"><h2>Room Radar isn't answering</h2><p>${esc(this._error)}</p><button class="btn" data-act="retry">Try again</button></div>` : `<p class="empty">Loading…</p>`;
      return;
    }
    ({ live: () => this._renderLiveTab(), plans: () => this._renderEditor(), proxies: () => this._renderProxies(), calibrate: () => this._renderWizard() })[this._tab]();
  }

  _renderNotice() {
    const notes = [];
    if (this._offline) notes.push(["bad", "The connection to Home Assistant was lost, so this may be out of date. Trying again…"]);
    if (this._config?.bermuda === "missing") notes.push(["bad", "Bermuda isn't set up. Room Radar gets everything from it, so add the Bermuda BLE Trilateration integration first."]);
    if (this._config?.bermuda === "not_loaded") notes.push(["warn", "Bermuda isn't running at the moment. If this stays, check it in Settings → Devices &amp; services."]);
    if (LOADED_VERSION && this._config?.version && LOADED_VERSION !== this._config.version) notes.push(["info", `Room Radar was updated to ${esc(this._config.version)}. <button class="link" data-act="reload">Reload the page</button>`]);
    const off = this._live.proxies.filter((p) => p.online === false);
    if (off.length && this._tab !== "proxies") notes.push(["warn", `${off.length === 1 ? `${esc(off[0].name)} is offline` : `${off.length} proxies are offline`}, so rooms nearby may be wrong. <button class="link" data-act="tab" data-id="proxies">Show proxies</button>`]);
    const html = notes.map(([tone, text]) => `<div class="note ${tone}">${icon("warn")}<span>${text}</span></div>`).join("");
    const box = this.shadowRoot.getElementById("notice");
    if (box._html !== html) { box._html = html; box.innerHTML = html; }
  }

  /* Only what changes with every reading. The rest of the page, with its inputs, is left alone. */
  _renderLive() {
    this._renderNotice();
    if (this._tab === "live") { this._drawPeople(); this._drawStage(); this._drawWho(); }
    if (this._tab === "proxies") this._renderProxies();
    if (this._tab === "calibrate" && this._wizard?.step === "check") this._drawCheckNow();
  }

  /* Live */

  _setupSteps() {
    const plans = Object.values(this._config.plans);
    const placed = plans.reduce((n, p) => n + Object.keys(p.proxies).length, 0);
    return [
      ["Upload a picture of each floor", plans.length > 0, "scale"],
      ["Set the scale", plans.length > 0 && plans.every((p) => p.metres_per_px), "scale"],
      ["Mark the rooms", plans.length > 0 && plans.every((p) => p.rooms.length), "rooms"],
      ["Place the proxies", this._live.proxies.length > 0 && placed >= this._live.proxies.length, "proxies"],
    ];
  }

  _renderLiveTab() {
    const steps = this._setupSteps();
    const todo = this._admin && steps.some(([, done]) => !done);
    const shown = this._shownFloors().filter((f) => this._plan(f.id));
    const grip = (f) => (this._admin && shown.length > 1 ? `<button class="ic grip" data-act="grip" data-id="${esc(f.id)}" aria-label="Move ${esc(f.name)}. Drag it, or use the arrow keys." title="Drag to move">${icon("grip")}</button>` : "");
    this._main.innerHTML = `
      ${todo ? `<section class="card setup"><h2>Set up your floor plans</h2><ol>${steps.map(([name, done, mode]) => `<li class="${done ? "done" : ""}">${done ? icon("check") : `<span class="dot"></span>`}<button class="link" data-act="setup" data-mode="${mode}">${name}</button></li>`).join("")}</ol></section>` : ""}
      <div class="live ${shown.length ? "" : "noplans"}">
        <div>${shown.length ? `<div class="bar"><div class="seg" role="group" aria-label="View"><button data-act="view" data-id="plans" aria-pressed="${!this._is3d}">Plans</button><button data-act="view" data-id="3d" aria-pressed="${this._is3d}">3D</button></div>${this._admin ? `<label class="look">Look<select data-field="look">${Object.entries(LOOKS).map(([id, name]) => `<option value="${id}" ${this._look() === id ? "selected" : ""}>${name}</option>`).join("")}</select></label>` : ""}<label class="switch"><input type="checkbox" role="switch" data-field="ranging" ${this._ranging ? "checked" : ""}><i></i>Show distances</label><span class="rangeopts" ${this._ranging ? "" : "hidden"}>${this._rangeSeg("Drawn as", "rlines", this._rangeLines, "Circles", "Lines")}${this._rangeSeg("From", "rhere", this._rangeHere, "All proxies", "Same floor")}</span><span class="hint" id="rangehint" role="status"></span></div>` : ""}
        ${this._is3d && shown.length ? this._stageHtml() : `<div class="maps">${shown.map((f) => `<section class="card" data-card="${esc(f.id)}"><div class="cardhead">${grip(f)}<h2>${esc(f.name)}</h2></div>${this._mapHtml(f.id)}</section>`).join("")}</div>`}</div>
        <section class="card who" aria-live="off"></section>
      </div>`;
    this._loadImages();
    this._openStage();
    this._drawPeople();
    this._drawWho();
  }

  _mapHtml(floor, editing = false) {
    const plan = this._plan(floor);
    const look = editing ? "picture" : this._look();
    return `<div class="map${editing ? " editing" : ""} look-${look}" data-floor="${esc(floor)}" style="aspect-ratio:${plan.width}/${plan.height}">
      ${look === "picture" ? `<img alt="Floor plan" draggable="false" data-image="${esc(plan.image)}">` : ""}
      <svg viewBox="0 0 ${plan.width} ${plan.height}" preserveAspectRatio="none">${editing ? "" : `${look === "picture" ? "" : this._walls(plan)}${this._roomShapes(plan)}<g class="ranges"></g>`}</svg>
      <div class="over">${editing ? "" : this._roomLabels(plan) + this._proxyMarks(plan)}</div><div class="rangemarks"></div><div class="people"></div></div>`;
  }

  _look() { const look = this._config.layout.style; return look in LOOK_3D ? look : "picture"; }
  _roomName(room) { return (room.area_id && this._area(room.area_id)?.name) || room.name || "Room"; }
  _wallWidth(plan) { return plan.metres_per_px ? WALL_M / plan.metres_per_px : plan.width * 0.015; } // picture pixels
  _roomShapes(plan, selected) {
    return plan.rooms.map((r) => `<polygon class="room${r.id === selected ? " sel" : ""}${r.colour ? " tinted" : ""}" ${r.colour ? `style="--c:${esc(r.colour)}" ` : ""}data-room="${esc(r.id)}" points="${r.points.map((p) => p.join(",")).join(" ")}"/>`).join("");
  }
  /* A thick line round every room, under all of them: what shows between two rooms, and round the outside, is wall. */
  _walls(plan) {
    return plan.rooms.map((r) => `<polygon class="wall" stroke-width="${this._wallWidth(plan).toFixed(1)}" points="${r.points.map((p) => p.join(",")).join(" ")}"/>`).join("");
  }
  _at(plan, x, y) { return `left:${((x / plan.width) * 100).toFixed(3)}%;top:${((y / plan.height) * 100).toFixed(3)}%`; }
  _roomLabels(plan) {
    // The name goes at the top of the room, where people and proxies are least likely to cover it.
    return plan.rooms.map((r) => {
      const xs = r.points.map((p) => p[0]), ys = r.points.map((p) => p[1]);
      return `<span class="rlabel" style="${this._at(plan, (Math.min(...xs) + Math.max(...xs)) / 2, Math.min(...ys))}">${esc(this._roomName(r))}</span>`;
    }).join("");
  }
  _proxyMarks(plan, drag = false) {
    return Object.entries(plan.proxies).map(([id, at]) => {
      const p = this._proxy(id);
      return `<span class="pmark${p?.online === false ? " off" : ""}${drag ? " drag" : ""}" data-proxy="${esc(id)}" style="${this._at(plan, at.x, at.y)}" title="${esc(this._proxyName(id))}${p?.online === false ? " (offline)" : ""}">${icon("proxy")}</span>`;
    }).join("");
  }

  async _loadImages() {
    for (const img of this._main.querySelectorAll("img[data-image]")) {
      const name = img.dataset.image;
      const floor = img.closest(".map").dataset.floor;
      try {
        this._images[name] ||= this._fetchImage(floor);
        const url = await this._images[name];
        this._images[name] = url;
        if (img.isConnected) img.src = url;
      } catch {
        delete this._images[name];
        img.alt = "The picture could not be loaded";
      }
    }
  }
  // An <img> can't send the sign-in token, so the picture is fetched first.
  async _fetchImage(floor) {
    const res = await this._hass.fetchWithAuth(`/api/room_radar/plan/${encodeURIComponent(floor)}`);
    if (!res.ok) throw new Error(res.statusText);
    return URL.createObjectURL(await res.blob());
  }

  /* The one person whose distances are drawn, if they are on a plan. */
  _ranged() { return this._ranging ? this._visible().find((p) => p.id === this._rangeFor) : null; }

  _rangeSeg(label, act, on, off, yes) {
    return `<span class="seg" role="group" aria-label="${label}"><button data-act="${act}" data-id="" aria-pressed="${!on}">${off}</button><button data-act="${act}" data-id="1" aria-pressed="${on}">${yes}</button></span>`;
  }

  /* The distances to draw for somebody. */
  _rangesOf(p) {
    const all = ((p?.area_id || p?.guess) && p.position && p.ranges) || [];
    return this._rangeHere ? all.filter((r) => r.same_floor) : all;
  }

  /* A dashed circle around each proxy, as far out as it thinks the person is, or a dashed line from it to them. */
  _drawRanges() {
    const p = this._ranged(), ranges = this._rangesOf(p);
    for (const map of this._main.querySelectorAll(".map:not(.editing)")) {
      const plan = this._plan(map.dataset.floor), group = map.querySelector(".ranges"), marks = map.querySelector(".rangemarks");
      if (!plan || !group) continue;
      const here = ranges.length && p.position?.floor_id === map.dataset.floor ? ranges : [];
      for (const el of [...group.children]) if (el.localName !== (this._rangeLines ? "line" : "circle")) el.remove();
      for (const r of here) {
        if (this._rangeLines) {
          let line = group.querySelector(`[data-range="${CSS_escape(r.proxy)}"]`);
          if (!line) {
            line = document.createElementNS("http://www.w3.org/2000/svg", "line");
            line.dataset.range = r.proxy;
            group.append(line);
          }
          for (const [name, value] of [["x1", r.x], ["y1", r.y], ["x2", p.position.x], ["y2", p.position.y]]) line.setAttribute(name, value);
          line.style.stroke = this._color(p.id);
          line.classList.toggle("other", !r.same_floor);
          continue;
        }
        let circle = group.querySelector(`[data-range="${CSS_escape(r.proxy)}"]`);
        if (!circle) {
          circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
          circle.dataset.range = r.proxy;
          group.append(circle);
        }
        for (const [name, value] of [["cx", r.x], ["cy", r.y], ["r", Math.max(r.radius, plan.width / 200)]]) circle.setAttribute(name, value);
        circle.style.r = `${Math.max(r.radius, plan.width / 200)}px`; // so that it can grow and shrink smoothly
        circle.style.stroke = this._color(p.id);
        circle.classList.toggle("other", !r.same_floor);
      }
      for (const el of [...group.children]) if (!here.some((r) => r.proxy === el.dataset.range)) el.remove();
      const html = here.map((r) => {
        if (r.x < 0 || r.y < 0 || r.x > plan.width || r.y > plan.height) return ""; // beside this floor, only its circle shows
        const floor = this._config.floors.find((f) => f.id === this._proxy(r.proxy)?.floor_id)?.name;
        return `${r.same_floor ? "" : `<span class="pmark ghost" style="${this._at(plan, r.x, r.y)}" title="${esc(this._proxyName(r.proxy))}${floor ? `, ${esc(floor)}` : ""}">${icon("proxy")}</span>`}<span class="dist${r.same_floor ? "" : " above"}" style="${this._at(plan, r.x, r.y)}">${metres(r.distance)}</span>`;
      }).join("");
      if (marks._html !== html) { marks._html = html; marks.innerHTML = html; }
    }
    const hint = this._main.querySelector("#rangehint");
    if (!hint) return;
    const name = p && esc(short(p.name));
    const text = !this._ranging ? "" : !p ? "Click a person to see how far away each proxy thinks they are."
      : !p.home ? `${name} is away.` : !p.area_id && !p.guess ? `${name} isn't near a proxy, so there is nothing to draw.`
      : !p.position ? `There is no plan for the floor ${name} is on.` : !this._plan(p.position.floor_id)?.metres_per_px ? "Set the scale of this plan first."
      : !ranges.length ? `No proxy ${this._rangeHere ? "on this floor" : "on the plan"} hears ${name} right now.`
      : `${this._rangeLines ? `Each line shows how far a proxy thinks ${name} is.` : `The ${this._is3d ? "spheres" : "circles"} should meet at or near ${name}. The wider they miss each other, the rougher the spot.`}${ranges.some((r) => !r.same_floor) ? " Dotted ones are from another floor." : ""}`;
    if (hint._html !== text) { hint._html = text; hint.innerHTML = text; }
  }

  _drawPeople() {
    const ranged = this._ranged();
    this._drawRanges();
    for (const map of this._main.querySelectorAll(".map:not(.editing)")) {
      const floor = map.dataset.floor, plan = this._plan(floor), layer = map.querySelector(".people");
      if (!plan) continue;
      const here = this._visible().filter((p) => (p.area_id || p.guess) && p.position?.floor_id === floor);
      const width = map.clientWidth || 600, step = 34;
      const spots = [];
      for (const p of here) {
        let x = (p.position.x / plan.width) * width;
        const y = (p.position.y / plan.width) * width;
        // Two people in one spot stand next to each other instead of on top of each other.
        for (let i = 0; i < here.length && spots.some((s) => Math.abs(s.x - x) < step && Math.abs(s.y - y) < step); i++) x += step;
        x = clamp(x, 16, Math.max(16, width - 16));
        spots.push({ x, y });
        let el = layer.querySelector(`[data-person="${CSS_escape(p.id)}"]`);
        if (!el) {
          el = document.createElement("div");
          el.dataset.person = p.id;
          el.innerHTML = `<b></b><span></span>`;
          layer.append(el);
        }
        el.dataset.act = "range";
        el.dataset.id = p.id;
        el.className = `person${p.position.exact ? "" : " rough"}${this._ranging ? " pick" : ""}${ranged && ranged.id !== p.id ? " faded" : ""}`;
        el.style.cssText = `left:${((x / width) * 100).toFixed(2)}%;top:${clamp((p.position.y / plan.height) * 100, 0, 100).toFixed(2)}%;--c:${this._color(p.id)}`;
        el.title = p.position.exact ? `${p.name}, estimated position` : `${p.name}, near here`;
        el.firstChild.textContent = initials(p.name);
        el.lastChild.textContent = short(p.name);
      }
      for (const el of [...layer.children]) if (!here.some((p) => p.id === el.dataset.person)) el.remove();
    }
  }

  // Bermuda's room, or the one without a proxy that Room Radar worked out.
  _shownRoom(p) {
    const room = p.guess || p;
    return room.area_id ? this._areaName(room.area_id) : room.name;
  }

  _drawWho() {
    const box = this._main.querySelector(".who");
    if (!box) return;
    const people = this._visible();
    const groups = [];
    for (const floor of this._shownFloors()) {
      const rooms = {};
      for (const p of people) {
        const on = p.guess ? p.position.floor_id : p.area_id && this._area(p.area_id)?.floor_id;
        if (p.home && on === floor.id) (rooms[this._shownRoom(p)] ||= []).push(p);
      }
      const names = Object.keys(rooms).sort((a, b) => a.localeCompare(b));
      if (names.length) groups.push(`<h3>${esc(floor.name)}</h3>${names.map((id) => `<div class="roomrow"><h4>${esc(id)}</h4>${rooms[id].map((p) => this._whoRow(p)).join("")}</div>`).join("")}`);
    }
    const unsure = people.filter((p) => p.home && !p.guess && !this._area(p.area_id));
    const away = people.filter((p) => !p.home);
    if (unsure.length) groups.push(`<h3>Home, not near a proxy</h3><div class="roomrow">${unsure.map((p) => this._whoRow(p)).join("")}</div>`);
    if (away.length) groups.push(`<h3>Away</h3><div class="roomrow">${away.map((p) => this._whoRow(p)).join("")}</div>`);
    const hidden = this._live.people.filter((p) => p.hidden);
    const html = `<h2>Who's where</h2>${groups.join("") || `<p class="hint">${this._live.people.length ? "Everyone is hidden." : "Bermuda isn't tracking any phones yet. Choose them in Bermuda's settings, under Select Devices."}</p>`}
      ${hidden.length && this._admin ? `<button class="link" data-act="hidden">${this._showHidden ? "Leave out hidden phones" : `${hidden.length} hidden`}</button>${this._showHidden ? hidden.map((p) => this._whoRow(p)).join("") : ""}` : ""}`;
    if (box._html === html) return;
    // Drawing the list again would take the focus away from somebody using the keyboard.
    const focus = this.shadowRoot.activeElement?.closest?.(".who") ? this.shadowRoot.activeElement.dataset : null;
    box._html = html;
    box.innerHTML = html;
    if (focus) [...box.querySelectorAll("button")].find((b) => b.dataset.act === focus.act && b.dataset.id === focus.id)?.focus();
  }

  _whoRow(p) {
    const open = this._open.has(p.id), nearest = p.readings[0];
    const sub = !p.home ? (p.age == null ? "Not seen yet" : `Last seen ${ago(p.age)}`) : nearest ? `${metres(nearest.distance)} from ${esc(this._proxyName(nearest.proxy))}` : "No recent distance";
    const worked = !p.guess ? "" : p.guess.held ? " · staying on this floor for now" : p.guess.pin ? " · matched to a pin" : " · room worked out from distances";
    const far = Math.max(1, ...p.readings.map((r) => r.distance));
    return `<div class="whorow${p.home ? "" : " dim"}${this._ranging && this._rangeFor === p.id ? " ranged" : ""}">
      <button class="whobtn" data-act="unfold" data-id="${esc(p.id)}" aria-expanded="${open}"><i style="--c:${this._color(p.id)}">${esc(initials(p.name))}</i><span><b>${esc(p.name)}</b><small>${sub}${worked}</small></span></button>
      ${this._admin ? `<button class="ic" data-act="person" data-id="${esc(p.id)}" aria-label="Edit ${esc(p.name)}">${icon("edit")}</button>` : ""}
      ${open ? `<div class="dists">${p.readings.length ? p.readings.map((r) => `<div><span>${esc(this._proxyName(r.proxy))}</span><em><s style="width:${((r.distance / far) * 100).toFixed(0)}%"></s></em><b>${metres(r.distance)}</b></div>`).join("") : "No proxy hears this phone right now."}</div>` : ""}</div>`;
  }

  /* Proxies */

  _renderProxies() {
    const list = [...this._live.proxies].sort((a, b) => (a.online === false ? 0 : 1) - (b.online === false ? 0 : 1) || a.name.localeCompare(b.name));
    const off = list.filter((p) => p.online === false).length;
    const weak = list.filter((p) => p.online && p.wifi != null && p.wifi < WEAK_WIFI);
    const noSensors = list.some((p) => p.online && !p.wifi_entity);
    const html = `<section class="card"><h2>Bluetooth proxies</h2>
      <p class="hint">${list.length ? `${list.length - off} of ${list.length} online.` : "Bermuda hasn't found any Bluetooth proxies yet."}${weak.length ? ` ${weak.length === 1 ? `${esc(weak[0].name)} has` : `${weak.length} proxies have`} weak Wi-Fi, which can delay or drop readings.` : ""}</p>
      <div class="proxies">${list.map((p) => {
        const heard = this._live.people.filter((x) => x.readings.some((r) => r.proxy === p.id)).length;
        const onPlan = Object.values(this._config.plans).some((plan) => plan.proxies[p.id]);
        return `<article class="proxy${p.online === false ? " off" : ""}">
          <h3><span class="state ${p.online === false ? "bad" : p.online ? "ok" : ""}"></span>${esc(p.name)}</h3>
          <small>${p.area_id ? esc(this._areaName(p.area_id)) : `<span class="warntext">No area. Bermuda needs one: set it on the device in Home Assistant.</span>`}</small>
          <dl><div><dt>Status</dt><dd>${p.online === false ? "Offline" : p.online ? "Online" : "Unknown"}</dd></div>
          <div><dt>Wi-Fi signal</dt><dd class="${p.wifi != null && p.wifi < WEAK_WIFI ? "warntext" : ""}">${p.wifi == null ? "–" : `${Math.round(p.wifi)} dBm, ${wifiWord(p.wifi)}`}</dd></div>
          <div><dt>Running for</dt><dd>${p.uptime == null ? "–" : lasted(p.uptime)}</dd></div>
          <div><dt>Phones heard</dt><dd>${heard}</dd></div></dl>
          ${this._admin ? `<div class="row">${onPlan ? `<span class="hint">${icon("check")} On the plan</span>` : `<button class="btn small" data-act="place" data-id="${esc(p.id)}">Place on the plan</button>`}${p.online === false ? `<button class="btn small" data-act="forget" data-id="${esc(p.id)}">Forget</button>` : ""}</div>` : ""}
        </article>`;
      }).join("")}</div>
      ${noSensors ? `<p class="hint">A dash means that the proxy has no sensor for it. On an ESPHome proxy, add the <code>wifi_signal</code> and <code>uptime</code> sensors to its configuration. A Bluetooth adapter inside the server has neither.</p>` : ""}</section>`;
    if (this._main._proxies === html && this._main.querySelector(".proxies")) return;
    const focus = this.shadowRoot.activeElement?.dataset;
    this._main._proxies = html;
    this._main.innerHTML = html;
    if (focus?.id) [...this._main.querySelectorAll("button")].find((b) => b.dataset.act === focus.act && b.dataset.id === focus.id)?.focus();
  }

  /* Floor plan editor */

  _renderEditor() {
    const floors = this._config.floors, plan = this._plan(this._floor);
    if (!floors.length) {
      this._main.innerHTML = `<div class="empty"><h2>No floors</h2><p>Add floors and areas in Settings → Areas first.</p></div>`;
      return;
    }
    if (this._aligning) { this._renderAlign(); return; }
    const modes = [["scale", "Scale and height", "ruler", plan?.metres_per_px], ["rooms", "Rooms", "room", plan?.rooms.length], ["proxies", "Proxies", "proxy", plan && Object.keys(plan.proxies).length]];
    this._main.innerHTML = `<div class="chips">${floors.map((f) => `<button class="chip" aria-pressed="${f.id === this._floor}" data-act="floor" data-id="${esc(f.id)}">${esc(f.name)}</button>`).join("")}
        ${this._alignable().length > 1 || Object.keys(this._config.plans).length > 1 ? `<button class="btn small align" data-act="align">${icon("layers")}Align plans</button>` : ""}</div>
      ${plan ? `<div class="editor"><section class="card"><div class="steps">${modes.map(([id, name, ic, done], i) => `<button aria-pressed="${id === this._mode}" data-act="mode" data-id="${id}">${done ? icon("check") : icon(ic)}${i + 1}. ${name}</button>`).join("")}</div>
          <p class="help"></p>${this._mapHtml(this._floor, true)}</section>
          <section class="card side"></section></div>`
        : `<label class="card drop">${icon("upload")}<h2>Add a plan of ${esc(floors.find((f) => f.id === this._floor).name)}</h2>
          <p>Drop a picture here, or click to choose one. A photo of a drawing, a screenshot or an estate agent's plan all work: PNG, JPEG or WebP.</p>
          <input type="file" accept="image/png,image/jpeg,image/webp" data-field="picture"></label>`}`;
    if (plan) { this._loadImages(); this._drawEditor(); this._drawSide(); }
  }

  _drawEditor() {
    const map = this._main.querySelector(".map.editing"), plan = this._plan(this._floor);
    if (!map || !plan) return;
    const d = this._draft, points = d?.points || [];
    let shapes = this._roomShapes(plan, this._selected);
    let over = this._roomLabels(plan);
    if (this._mode === "proxies") over += this._proxyMarks(plan, true);
    if (this._mode === "rooms" && d?.rect) {
      const [a, b] = d.rect;
      shapes += `<rect class="draft" x="${Math.min(a[0], b[0])}" y="${Math.min(a[1], b[1])}" width="${Math.abs(a[0] - b[0])}" height="${Math.abs(a[1] - b[1])}"/>`;
    } else if (points.length) {
      shapes += `<polyline class="draft" points="${points.map((p) => p.join(",")).join(" ")}"/>`;
      over += points.map((p, i) => `<span class="handle draftpt${i === 0 && points.length > 2 ? " close" : ""}" style="${this._at(plan, ...p)}"></span>`).join("");
    }
    const room = this._mode === "rooms" && !d?.points && !d?.rect && plan.rooms.find((r) => r.id === this._selected);
    if (room) {
      // Halfway along each wall that is long enough, a smaller handle to pull a new corner out of.
      const least = (28 * plan.width) / (map.clientWidth || plan.width);
      over += room.points.map((p, i) => {
        const q = room.points[(i + 1) % room.points.length];
        return Math.hypot(q[0] - p[0], q[1] - p[1]) < least ? "" : `<span class="handle mid" data-mid="${i}" style="${this._at(plan, (p[0] + q[0]) / 2, (p[1] + q[1]) / 2)}"></span>`;
      }).join("");
      over += room.points.map((p, i) => `<span class="handle drag${i === this._corner ? " picked" : ""}" data-corner="${i}" style="${this._at(plan, ...p)}"></span>`).join("");
    }
    map.querySelector("svg").innerHTML = shapes;
    map.querySelector(".over").innerHTML = over;
    this._main.querySelector(".help").textContent = this._help(plan);
  }

  _help(plan) {
    const n = this._draft?.points?.length || 0;
    if (this._mode === "scale") {
      if (n === 1) return "Now tap the other end.";
      if (n === 2) return "Type how long that is in real life.";
      return plan.metres_per_px ? "Tap two points that you know the distance between to set the scale again." : "Tap the two ends of something you know the length of, such as a wall. Longer is more accurate.";
    }
    if (this._mode === "rooms" && !n && this._selected && plan.rooms.some((r) => r.id === this._selected)) return "Drag a corner to move it. Tap or drag a + to add one. Tap a corner, then Remove, to take it away.";
    if (this._mode === "rooms" && !n && this._tracing) return "Tap a clear part of a room, away from its name.";
    if (this._mode === "rooms") return n ? (n > 2 ? "Tap the first corner again to finish." : "Tap the next corner.") : "Drag across a room to draw a rectangle, or tap each corner of an odd-shaped one. To change a room’s shape, tap it.";
    return this._placing ? `Tap where ${this._proxyName(this._placing)} is.` : "Choose a proxy from the list, then tap where it is. Drag one to move it.";
  }

  _drawSide() {
    const side = this._main.querySelector(".side"), plan = this._plan(this._floor);
    if (!side || !plan) return;
    const foot = `<div class="foot"><label class="btn small">${icon("upload")}Replace the picture<input type="file" accept="image/png,image/jpeg,image/webp" data-field="picture"></label><button class="btn small" data-act="delplan">${icon("trash")}Delete this plan</button></div>`;
    let html = "";
    if (this._mode === "scale") {
      html = `<h2>Scale</h2>${this._draft?.points?.length === 2
        ? `<form data-form="scale"><label>Length in metres<input name="metres" type="number" inputmode="decimal" step="any" min="0.1" max="500" required></label><div class="row"><button class="btn go">Set the scale</button><button type="button" class="btn" data-act="cancel">Start again</button></div></form>`
        : plan.metres_per_px ? `<p>The whole picture is <b>${metres(plan.width * plan.metres_per_px)}</b> wide and <b>${metres(plan.height * plan.metres_per_px)}</b> high. Does that look right?</p><button class="btn go" data-act="mode" data-id="rooms">Next: rooms</button>`
        : `<p class="hint">Room Radar needs the scale to turn distances into a position.</p>`}
        <label class="gap">Room height in metres<input data-field="roomheight" type="number" inputmode="decimal" step="0.05" min="1.5" max="10" value="${plan.room_height ?? ROOM_HEIGHT}"></label><p class="hint">From this floor to its ceiling. It says how far apart the floors are.</p>`;
    } else if (this._mode === "rooms") {
      const name = this._draft?.naming;
      const used = new Set(plan.rooms.filter((r) => r.id !== name).map((r) => r.area_id));
      const options = (now) => this._config.areas.filter((a) => a.floor_id === this._floor && (!used.has(a.id) || a.id === now)).map((a) => `<option value="${esc(a.id)}" ${a.id === now ? "selected" : ""}>${esc(a.name)}</option>`).join("");
      const naming = plan.rooms.find((r) => r.id === name);
      html = `<h2>Rooms</h2>
        ${naming ? `<form data-form="room"><label>Which room is this?<select name="area"><option value="">Not a Home Assistant area</option>${options(naming.area_id)}</select></label>
          <label class="own" ${naming.area_id ? "hidden" : ""}>Name<input name="name" maxlength="100" value="${esc(naming.area_id ? "" : naming.name)}"></label><button class="btn go">Save</button></form>` : ""}
        ${naming ? "" : `<button class="btn${this._tracing ? " go" : ""}" data-act="trace" aria-pressed="${this._tracing}">${this._tracing ? "Tracing: tap a room" : "Trace rooms from the picture"}</button><p class="hint">Tracing follows the dark walls round the spot you tap. Drag the corners afterwards to tidy it.</p>`}
        ${this._paletteHtml(plan.rooms.find((r) => r.id === (name || this._selected)))}
        ${this._corner != null && plan.rooms.find((r) => r.id === this._selected)?.points.length > 3 ? `<div class="row"><button class="btn" data-act="delcorner">${icon("trash")}Remove the chosen corner</button></div>` : ""}
        ${this._draft?.points?.length ? `<div class="row">${this._draft.points.length > 2 ? `<button class="btn go" data-act="finish">Finish the room</button>` : ""}<button class="btn" data-act="cancel">Cancel</button></div>` : ""}
        ${plan.rooms.length ? `<ul class="list">${plan.rooms.map((r) => `<li class="${r.id === this._selected ? "sel" : ""}"><button class="grow" data-act="room" data-id="${esc(r.id)}">${esc(this._roomName(r))}${r.area_id ? "" : ` <small>not an area</small>`}</button><button class="ic" data-act="nameroom" data-id="${esc(r.id)}" aria-label="Rename ${esc(this._roomName(r))}">${icon("edit")}</button><button class="ic" data-act="delroom" data-id="${esc(r.id)}" aria-label="Delete ${esc(this._roomName(r))}">${icon("trash")}</button></li>`).join("")}</ul>
          ${naming ? "" : `<button class="btn go" data-act="mode" data-id="proxies">Next: proxies</button>`}` : naming ? "" : `<p class="hint">No rooms yet.</p>`}`;
    } else {
      const here = this._live.proxies.filter((p) => plan.proxies[p.id]);
      const rest = this._live.proxies.filter((p) => !plan.proxies[p.id]).sort((a, b) => (b.floor_id === this._floor) - (a.floor_id === this._floor) || a.name.localeCompare(b.name));
      const auto = rest.filter((p) => p.area_id && plan.rooms.some((r) => r.area_id === p.area_id));
      html = `<h2>Proxies</h2>
        ${auto.length ? `<button class="btn go" data-act="autoplace">Put ${auto.length === 1 ? esc(auto[0].name) : `${auto.length} proxies`} in ${auto.length === 1 ? "its room" : "their rooms"}</button><p class="hint">Then drag ${auto.length === 1 ? "it" : "each one"} to the exact spot.</p>` : ""}
        ${rest.length ? `<h3>To place</h3><ul class="list">${rest.map((p) => `<li class="${this._placing === p.id ? "sel" : ""}"><button class="grow" data-act="pick" data-id="${esc(p.id)}">${esc(p.name)} <small>${p.area_id ? esc(this._areaName(p.area_id)) : "no area"}${p.floor_id !== this._floor ? ", other floor" : ""}</small></button></li>`).join("")}</ul>` : ""}
        ${here.length ? `<h3>On this plan</h3><ul class="list">${here.map((p) => `<li><span class="grow">${esc(p.name)}</span><input class="num" data-field="proxyheight" data-id="${esc(p.id)}" type="number" inputmode="decimal" step="0.1" min="0" max="10" value="${plan.proxies[p.id].z ?? PROXY_HEIGHT}" aria-label="Height of ${esc(p.name)} above the floor, in metres"><small>m</small><button class="ic" data-act="unplace" data-id="${esc(p.id)}" aria-label="Take ${esc(p.name)} off the plan">${icon("cross")}</button></li>`).join("")}</ul><p class="hint">The number is how high the proxy is above the floor.</p>` : ""}
        ${here.length < 3 ? `<p class="hint">With three or more proxies, Room Radar can work out a position. With fewer it shows people in their room, nearest the closest proxy. Once the plans are aligned, proxies on other floors count too.</p>` : ""}
        ${rest.length ? "" : `<button class="btn go" data-act="tab" data-id="calibrate">Next: calibrate</button>`}`;
    }
    side.innerHTML = html + foot;
  }

  _paletteHtml(room) {
    if (!room) return "";
    const swatch = (value, label) => `<button type="button" class="swatch${value ? "" : " none"}" ${value ? `style="--c:${value}" ` : ""}data-act="colour" data-id="${esc(room.id)}" data-colour="${value}" aria-pressed="${(room.colour || "") === value}" aria-label="${label}" title="${label}"></button>`;
    return `<div class="palette" role="group" aria-label="Colour of ${esc(this._roomName(room))}"><span>Colour of ${esc(this._roomName(room))}</span><div>${swatch("", "No colour")}${ROOM_COLOURS.map(([v, n]) => swatch(v, n)).join("")}<input type="color" data-field="roomcolour" data-id="${esc(room.id)}" value="${esc(room.colour || "#3f8fd2")}" aria-label="Any other colour" title="Any other colour"></div></div>`;
  }

  _paintRoom(id, colour) {
    const room = this._plan(this._floor).rooms.find((r) => r.id === id);
    if (!room) return;
    if (colour) room.colour = colour; else delete room.colour;
    this._savePlan(); this._drawEditor();
    // Only the swatches are drawn again, so that a name being typed stays.
    const palette = this._main.querySelector(".palette");
    if (palette) palette.outerHTML = this._paletteHtml(room);
  }

  _point(e, snap = false) {
    const map = this._main.querySelector(".map.editing"), plan = this._plan(this._floor), box = map.getBoundingClientRect();
    const px = plan.width / box.width; // picture pixels per screen pixel
    const at = [clamp((e.clientX - box.left) * px, 0, plan.width), clamp((e.clientY - box.top) * px, 0, plan.height)];
    if (snap) {
      // Line up with corners that are already there, so that neighbouring rooms share a wall.
      const skip = this._drag?.corner != null ? this._selected : null;
      const corners = [...plan.rooms.filter((r) => r.id !== skip).flatMap((r) => r.points), ...(this._draft?.points || [])];
      for (const axis of [0, 1]) {
        let best = 8 * px;
        const raw = at[axis];
        for (const c of corners) if (Math.abs(c[axis] - raw) < best) { best = Math.abs(c[axis] - raw); at[axis] = c[axis]; }
      }
    }
    return at.map((v) => Math.round(v * 10) / 10);
  }

  _pointerDown(e) {
    if (e.button) return;
    const grip = e.target.closest(".grip");
    if (grip) { e.preventDefault(); grip.focus({ preventScroll: true }); this._dragCard(grip); return; }
    if (e.target.closest(".stage")) { this._stageDown(e); return; }
    if (e.target.closest(".stackmap")) { this._alignDown(e); return; }
    if (!e.target.closest(".map.editing")) return;
    e.preventDefault();
    const proxy = e.target.closest("[data-proxy]"), corner = e.target.closest("[data-corner]");
    this._drag = { x: e.clientX, y: e.clientY, from: this._point(e, this._mode === "rooms"), moved: false,
      proxy: this._mode === "proxies" ? proxy?.dataset.proxy : null, corner: corner ? Number(corner.dataset.corner) : null,
      mid: e.target.closest("[data-mid]") ? Number(e.target.closest("[data-mid]").dataset.mid) : null,
      room: e.target.closest("[data-room]")?.dataset.room };
    this._main.querySelector(".map.editing").setPointerCapture(e.pointerId);
  }

  _pointerMove(e) {
    const g = this._drag;
    if (!g) return;
    if (!g.moved && Math.hypot(e.clientX - g.x, e.clientY - g.y) < 6) return;
    g.moved = true;
    const plan = this._plan(this._floor);
    if (g.mid != null) { // the first movement makes the corner, which is then dragged like any other
      const points = plan.rooms.find((r) => r.id === this._selected).points;
      if (points.length >= 100) return;
      points.splice(g.mid + 1, 0, g.from);
      g.corner = this._corner = g.mid + 1;
      g.mid = null;
    }
    if (g.proxy) { const [x, y] = this._point(e); Object.assign(plan.proxies[g.proxy], { x, y }); }
    else if (g.corner != null) plan.rooms.find((r) => r.id === this._selected).points[g.corner] = this._point(e, true);
    else if (this._mode === "rooms" && !this._draft?.points?.length) this._draft = { rect: [g.from, this._point(e, true)] };
    this._drawEditor();
  }

  _pointerUp(e) {
    const g = this._drag;
    if (!g) return;
    const plan = this._plan(this._floor);
    if (g.moved && (g.proxy || g.corner != null)) { this._drag = null; this._savePlan(); this._drawEditor(); this._drawSide(); return; }
    if (g.mid != null) { // a tap on a plus adds the corner where it is
      const points = plan.rooms.find((r) => r.id === this._selected).points, p = points[g.mid], q = points[(g.mid + 1) % points.length];
      this._drag = null;
      if (points.length < 100) {
        points.splice(g.mid + 1, 0, [Math.round((p[0] + q[0]) / 2), Math.round((p[1] + q[1]) / 2)]);
        this._corner = g.mid + 1;
        this._savePlan(); this._drawEditor(); this._drawSide();
      }
      return;
    }
    if (g.corner != null) { this._drag = null; this._corner = g.corner; this._drawEditor(); this._drawSide(); return; }
    const at = this._point(e, this._mode === "rooms");
    this._drag = null;
    if (this._mode === "scale") {
      const points = this._draft?.points || [];
      this._draft = { points: points.length === 1 ? [points[0], at] : [at] };
      this._drawEditor(); this._drawSide();
      this._main.querySelector("[name=metres]")?.focus();
    } else if (this._mode === "proxies") {
      if (this._placing && !g.moved) {
        plan.proxies[this._placing] = { x: at[0], y: at[1] };
        this._placing = null;
        this._savePlan();
      }
    } else if (this._draft?.rect) {
      const [[x1, y1], [x2, y2]] = this._draft.rect;
      this._draft = null;
      const box = this._main.querySelector(".map.editing").clientWidth, least = (12 * plan.width) / box;
      if (Math.abs(x1 - x2) < least || Math.abs(y1 - y2) < least) { this._drawEditor(); return; } // a slip, not a room
      this._addRoom([[x1, y1], [x2, y1], [x2, y2], [x1, y2]]);
    } else if (!g.moved && this._tracing && !g.room) {
      this._tracing = false;
      this._trace(at);
    } else if (!g.moved) {
      this._corner = null;
      this._tracing = false;
      const points = this._draft?.points || [];
      if (!points.length && g.room) { this._selected = this._selected === g.room ? null : g.room; this._draft = null; }
      else if (points.length > 2 && this._near(points[0], e)) { this._addRoom(points); return; }
      else { this._selected = null; this._draft = { points: [...points, at] }; }
      this._drawEditor(); this._drawSide();
    }
  }

  async _trace([x, y]) {
    const plan = this._plan(this._floor), floor = this._floor;
    try {
      this._images[plan.image] ||= this._fetchImage(floor);
      const img = new Image();
      img.src = await this._images[plan.image];
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = plan.width;
      canvas.height = plan.height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, plan.width, plan.height);
      // Doorways up to about 1.2 m are closed. Without a scale, guess from the size of the picture.
      const reach = Math.round(plan.metres_per_px ? 0.6 / plan.metres_per_px : Math.max(plan.width, plan.height) / 25);
      const points = traceRoom(ctx.getImageData(0, 0, plan.width, plan.height).data, plan.width, plan.height, Math.round(x), Math.round(y), reach);
      if (this._floor !== floor || this._mode !== "rooms") return;
      if (!points) { this._toast("No walls were found all round that spot. Tap another part of the room, or draw it by hand.", true); return; }
      this._addRoom(points);
      this._drawEditor(); this._drawSide();
    } catch { this._toast("The picture could not be read.", true); }
  }

  _near([x, y], e) {
    const box = this._main.querySelector(".map.editing").getBoundingClientRect(), plan = this._plan(this._floor);
    return Math.hypot(e.clientX - box.left - (x / plan.width) * box.width, e.clientY - box.top - (y / plan.height) * box.height) < 16;
  }

  _addRoom(points) {
    const plan = this._plan(this._floor), id = newId();
    plan.rooms.push({ id, name: `Room ${plan.rooms.length + 1}`, area_id: null, points });
    this._selected = id;
    this._corner = null;
    this._draft = { naming: id };
    this._savePlan();
  }

  /* Saving happens after every change. Saves run one after another, so an older one can't overwrite a newer one. */
  _savePlan() {
    this._drawEditor();
    this._drawSide();
    return this._storePlan();
  }

  _storePlan() {
    const floor = this._floor, { metres_per_px, rooms, proxies, room_height } = this._plan(floor);
    const plan = JSON.parse(JSON.stringify({ metres_per_px, rooms, proxies, room_height })); // leaves out a height never set
    this._saving = (this._saving || Promise.resolve()).then(async () => {
      try {
        const plans = await this._ws("save_plan", { floor_id: floor, plan });
        // Take over only what this save can have changed elsewhere: a proxy moved here from another floor.
        for (const [id, other] of Object.entries(plans)) if (id !== floor && this._plan(id)) this._plan(id).proxies = other.proxies;
      } catch (err) {
        this._toast(`That could not be saved: ${err?.message || "no answer"}`, true);
        await this._loadConfig();
      }
    });
    return this._saving;
  }

  async _upload(file) {
    const floor = this._floor;
    try {
      const { blob, width, height } = await this._shrink(file);
      const res = await this._hass.fetchWithAuth(`/api/room_radar/plan/${encodeURIComponent(floor)}?width=${width}&height=${height}`, { method: "POST", body: blob, headers: { "Content-Type": blob.type } });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.message || `Home Assistant answered ${res.status}`);
      this._config.plans[floor] = await res.json();
      this._draft = null; this._selected = null; this._mode = "scale";
      this._render();
    } catch (err) {
      this._toast(err.message, true);
      this._render();
    }
  }

  async _shrink(file) {
    if (file.type === "image/svg+xml") throw new Error("Use a PNG, JPEG or WebP picture.");
    const bitmap = await createImageBitmap(file).catch(() => { throw new Error("That picture can't be read here. Try a PNG or JPEG."); });
    const { width, height } = bitmap, ratio = Math.min(1, MAX_PICTURE / Math.max(width, height));
    if (ratio === 1 && file.size < 8e6 && /^image\/(png|jpeg|webp)$/.test(file.type)) return { blob: file, width, height };
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; // a JPEG has no transparency, and would turn it black
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((done) => canvas.toBlob(done, "image/jpeg", 0.9));
    return { blob, width: canvas.width, height: canvas.height };
  }

  /* The 3D view. A canvas and some plain geometry: the view has no perspective, so a picture lying on a floor is only
   * skewed, and a sphere is always a circle. Everything is in metres: x and y as on the plans, z upwards. */

  _stageHtml() {
    const floors = this._house();
    if (!floors.length) return `<section class="card empty"><h2>No scale yet</h2><p>The 3D view needs to know how large your plans are.</p>${this._admin ? `<button class="btn go" data-act="setup" data-mode="scale">Set the scale</button>` : ""}</section>`;
    if (!floors.some((f) => f.id === this._only)) this._only = null;
    const chip = (id, name) => `<button class="chip" data-act="only" data-id="${esc(id)}" aria-pressed="${id === (this._only || "")}">${esc(name)}</button>`;
    return `<section class="card"><div class="stagebar">${floors.length > 1 ? `<div class="chips">${chip("", "All floors")}${this._shownFloors().filter((f) => floors.some((x) => x.id === f.id)).map((f) => chip(f.id, f.name)).join("")}</div>` : ""}
        <div class="zoom"><button class="ic" data-act="zoom" data-id="1.25" aria-label="Zoom in">${icon("plus")}</button><button class="ic" data-act="zoom" data-id="0.8" aria-label="Zoom out">${icon("minus")}</button><button class="btn small" data-act="front">Reset</button></div></div>
      <canvas class="stage" tabindex="0" role="application" aria-label="Your home in 3D. The arrow keys turn it, plus and minus zoom. The list has the same people as text."></canvas>
      <p class="hint">Drag to turn it.${floors.some((f) => !f.aligned) && floors.length > 1 ? ` The plans aren't aligned yet, so the floors may not sit right on each other. ${this._admin ? `<button class="link" data-act="goalign">Align plans</button>` : ""}` : ""}</p></section>`;
  }

  /* Every floor with a scale, from the lowest up, and where it is in the house. */
  _house() {
    const { align } = this._config.layout, all = this._config.floors.filter((f, _, list) => f.id !== "_home" || list.length === 1);
    let z = 0;
    const floors = [];
    for (const f of all) {
      const plan = this._plan(f.id), height = plan?.room_height ?? ROOM_HEIGHT;
      if (plan?.metres_per_px) {
        const s = plan.metres_per_px, points = plan.rooms.length ? plan.rooms.flatMap((r) => r.points) : [[0, 0], [plan.width, plan.height]];
        const box = [0, 1].map((i) => points.map((p) => p[i] * s)).map((v) => [Math.min(...v), Math.max(...v)]);
        floors.push({ id: f.id, name: f.name, plan, s, z, height, box, at: align[f.id], aligned: !!align[f.id] });
      }
      z += height + FLOOR_THICKNESS;
    }
    // A floor that isn't lined up goes over the middle of one that is.
    const base = floors.find((f) => f.aligned) || floors[0];
    if (base) base.at ??= [0, 0];
    const middle = (f, i) => (f.box[i][0] + f.box[i][1]) / 2;
    for (const f of floors) f.at ??= [0, 1].map((i) => base.at[i] + middle(base, i) - middle(f, i));
    return floors;
  }

  _openStage() {
    const canvas = this._main.querySelector(".stage");
    if (!canvas) return;
    const floors = this._house(), span = (i) => [Math.min(...floors.map((f) => f.at[i] + f.box[i][0])), Math.max(...floors.map((f) => f.at[i] + f.box[i][1]))];
    const [x, y] = [span(0), span(1)], top = Math.max(...floors.map((f) => f.z + f.height));
    const stage = (this._stage = { canvas, floors, hits: [], now: {}, middle: [(x[0] + x[1]) / 2, (y[0] + y[1]) / 2, top / 2],
      across: Math.hypot(x[1] - x[0], y[1] - y[0]), top, still: matchMedia("(prefers-reduced-motion:reduce)").matches });
    stage.watch = new ResizeObserver(() => this._drawStage());
    stage.watch.observe(canvas);
    canvas.addEventListener("wheel", (e) => {
      e.preventDefault(); // the page stays where it is
      const box = canvas.getBoundingClientRect(), notch = e.deltaY * (e.deltaMode === 1 ? 33 : 1);
      this._zoomAt(Math.exp(-clamp(notch, -300, 300) * 0.0015), e.clientX - box.left - box.width / 2, e.clientY - box.top - box.height / 2);
    }, { passive: false });
    for (const f of floors) this._inkFor(f).then(() => this._drawStage(), () => {}); // without its picture, a floor still has its rooms
  }

  _closeStage() {
    if (!this._stage) return;
    this._stage.watch.disconnect();
    cancelAnimationFrame(this._stage.frame);
    this._stage = null;
  }

  /* Only the dark parts of a picture, so that you can see through a floor. */
  async _inkFor({ id, plan }) {
    const name = plan.image;
    if (this._ink[name]) return;
    this._images[name] ||= this._fetchImage(id);
    try { this._images[name] = await this._images[name]; } catch (err) { delete this._images[name]; throw err; }
    const img = new Image();
    img.src = this._images[name];
    await img.decode();
    const ratio = Math.min(1, 1400 / Math.max(img.naturalWidth, img.naturalHeight)), canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * ratio));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * ratio));
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height), d = pixels.data;
    for (let i = 0; i < d.length; i += 4) d[i + 3] = (d[i + 3] * (255 - Math.min(d[i], d[i + 1], d[i + 2]))) / 255;
    ctx.putImageData(pixels, 0, 0);
    this._ink[name] = canvas;
  }

  _turn(yaw, pitch, zoom = 1) {
    const c = this._cam;
    c.yaw += yaw;
    c.pitch = clamp(c.pitch + pitch, 0.15, Math.PI / 2);
    this._zoomAt(zoom, 0, 0);
  }

  /* Zooms keeping the point at x, y (pixels from the middle of the view) where it is. */
  _zoomAt(by, x, y) {
    const c = this._cam, zoom = clamp(c.zoom * by, 0.4, 6), grown = zoom / c.zoom;
    c.dx = x - (x - c.dx) * grown;
    c.dy = y - (y - c.dy) * grown;
    c.zoom = zoom;
    this._drawStage();
  }

  _stageDown(e) {
    const canvas = e.target, start = [e.clientX, e.clientY];
    let [x, y] = start, moved = false;
    const move = (m) => {
      if (!moved && Math.hypot(m.clientX - start[0], m.clientY - start[1]) < 6) return;
      moved = true;
      this._turn(-(m.clientX - x) * 0.008, (m.clientY - y) * 0.008);
      [x, y] = [m.clientX, m.clientY];
    };
    const end = (m) => {
      for (const [type, fn] of [["pointermove", move], ["pointerup", end], ["pointercancel", end]]) canvas.removeEventListener(type, fn);
      if (moved || m.type !== "pointerup" || !this._ranging || !this._stage) return;
      const box = canvas.getBoundingClientRect(), far = (h) => Math.hypot(h.x - m.clientX + box.left, h.y - m.clientY + box.top);
      const hit = this._stage.hits.filter((h) => far(h) < 22).sort((a, b) => far(a) - far(b))[0];
      if (!hit) return;
      this._rangeFor = this._rangeFor === hit.id ? null : hit.id;
      this._open = new Set(this._rangeFor ? [hit.id] : []);
      this._drawPeople(); this._drawStage(); this._drawWho();
    };
    for (const [type, fn] of [["pointermove", move], ["pointerup", end], ["pointercancel", end]]) canvas.addEventListener(type, fn);
    canvas.setPointerCapture(e.pointerId);
  }

  _drawStage() {
    const st = this._stage;
    if (!st || st.frame) return;
    st.frame = requestAnimationFrame((time) => {
      st.frame = null;
      if (this._stage === st && this._paintStage(st, time)) this._drawStage(); // somebody is still on the move
    });
  }

  /* Moves a number a little closer to where it should be, so that people walk instead of jump. */
  _glide(st, key, want, share) {
    const old = st.now[key];
    let next = want;
    if (old && !st.still && old.length === want.length) {
      next = want.map((v, i) => old[i] + (v - old[i]) * share);
      if (want.every((v, i) => Math.abs(v - next[i]) < 0.01)) next = want; else st.moving = true;
    }
    return (st.now[key] = next);
  }

  _paintStage(st, time) {
    const { canvas, floors } = st, w = canvas.clientWidth, h = canvas.clientHeight, dpr = window.devicePixelRatio || 1;
    if (!w || !h) return false;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
    const share = 1 - Math.exp(-Math.min(100, time - (st.time || time)) / 350);
    st.time = time;
    st.moving = false;
    st.hits = [];
    const ctx = canvas.getContext("2d"), { yaw, pitch, zoom, dx: slidX, dy: slidY } = this._cam;
    const [cos, sin, lie, stand] = [Math.cos(yaw), Math.sin(yaw), Math.sin(pitch), Math.cos(pitch)];
    const k = zoom * 0.94 * Math.min(w / st.across, h / (st.across * 0.72 + st.top * 0.72)); // pixels per metre
    const to = (x, y, z) => {
      const [dx, dy, dz] = [x - st.middle[0], y - st.middle[1], z - st.middle[2]];
      return [w / 2 + slidX + (dx * cos - dy * sin) * k, h / 2 + slidY + (dx * sin + dy * cos) * lie * k - dz * stand * k];
    };
    const path = (points) => { ctx.beginPath(); points.forEach((p, i) => ctx[i ? "lineTo" : "moveTo"](...p)); ctx.closePath(); };
    const flat = (x, y, z, r) => { ctx.beginPath(); ctx.ellipse(...to(x, y, z), r * k, r * k * lie, 0, 0, 7); }; // a circle lying down
    const label = (text, x, y, bold) => {
      ctx.font = `${bold ? 600 : 400} 12px ${getComputedStyle(this).fontFamily}`;
      const wide = ctx.measureText(text).width + 10;
      ctx.fillStyle = "rgba(255,255,255,.88)";
      ctx.beginPath(); ctx.roundRect(x - wide / 2, y - 8, wide, 16, 5); ctx.fill();
      ctx.fillStyle = "#1c1c1c"; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(text, x, y + 0.5);
    };
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const look = LOOK_3D[this._look()];
    if (look) { ctx.fillStyle = look[3]; ctx.fillRect(0, 0, w, h); }

    const ranged = this._ranged(), ranges = this._rangesOf(ranged);
    const seen = (f) => !this._only || this._only === f.id;
    const marks = [], people = [];
    for (const f of floors) {
      const { plan, s, z } = f, strong = seen(f), spot = (x, y, up = 0) => to(f.at[0] + x * s, f.at[1] + y * s, z + up);
      ctx.globalAlpha = strong ? 1 : 0.18;
      if (look) { // the walls, lying flat: the same thick line as on the 2D plans, skewed like the floor
        const [ox, oy] = spot(0, 0), m = s * k * dpr;
        ctx.setTransform(cos * m, sin * lie * m, -sin * m, cos * lie * m, ox * dpr, oy * dpr);
        ctx.strokeStyle = look[2]; ctx.lineWidth = this._wallWidth(plan); ctx.lineJoin = "miter";
        for (const room of plan.rooms) { path(room.points); ctx.stroke(); }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
      plan.rooms.forEach((room) => {
        path(room.points.map((p) => spot(...p)));
        ctx.fillStyle = look ? look[0] : "rgba(255,255,255,.55)"; ctx.fill();
        if (room.colour) { // a wash of the room's colour over the floor
          const alpha = ctx.globalAlpha;
          ctx.globalAlpha = alpha * (look ? look[4] : 0.3); ctx.fillStyle = room.colour; ctx.fill(); ctx.globalAlpha = alpha;
        } else if (!look) { ctx.fillStyle = "rgba(47,127,214,.13)"; ctx.fill(); }
      });
      const ink = !look && this._ink[plan.image];
      if (ink && strong) {
        const [ox, oy] = spot(0, 0), mx = (s * k * plan.width) / ink.width, my = (s * k * plan.height) / ink.height;
        ctx.setTransform(cos * mx * dpr, sin * lie * mx * dpr, -sin * my * dpr, cos * lie * my * dpr, ox * dpr, oy * dpr);
        ctx.drawImage(ink, 0, 0);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
      ctx.lineWidth = 1;
      for (const room of plan.rooms) {
        const pts = room.points;
        pts.forEach((p, i) => {
          const q = pts[(i + 1) % pts.length];
          path([spot(...p), spot(...q), spot(...q, f.height), spot(...p, f.height)]);
          ctx.fillStyle = look ? look[1] : "rgba(47,127,214,.06)"; ctx.fill();
          ctx.strokeStyle = look ? look[2] : "rgba(47,95,150,.4)"; ctx.stroke();
        });
      }
      if (strong && (this._only || floors.length === 1)) {
        for (const room of plan.rooms) {
          const xs = room.points.map((p) => p[0]), ys = room.points.map((p) => p[1]);
          label(this._roomName(room), ...spot((Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2));
        }
      }
      ctx.globalAlpha = 1;
      for (const [id, p] of Object.entries(plan.proxies)) {
        const range = ranges.find((r) => r.proxy === id);
        if (strong || range) marks.push({ id, range, x: f.at[0] + p.x * s, y: f.at[1] + p.y * s, z: z + (p.z ?? PROXY_HEIGHT), floor: z });
      }
      for (const p of this._visible()) {
        if (!(p.area_id || p.guess) || p.position?.floor_id !== f.id || !(strong || p === ranged)) continue;
        const [x, y, up] = this._glide(st, `p${p.id}`, [f.at[0] + p.position.x * s, f.at[1] + p.position.y * s, z + (p.position.height ?? PHONE_HEIGHT)], share);
        people.push({ p, x, y, up, floor: z });
      }
    }

    if (ranged) ctx.strokeStyle = ctx.fillStyle = this._color(ranged.id);
    for (const m of marks) {
      if (!m.range) continue;
      if (this._rangeLines) {
        const target = people.find((q) => q.p === ranged);
        if (!target) continue;
        ctx.lineWidth = 2; ctx.setLineDash(m.range.same_floor ? [7, 5] : [2, 5]);
        ctx.beginPath(); ctx.moveTo(...to(m.x, m.y, m.z)); ctx.lineTo(...to(target.x, target.y, target.up)); ctx.stroke();
        ctx.setLineDash([]);
        continue;
      }
      const [x, y] = to(m.x, m.y, m.z), [r] = this._glide(st, `r${ranged.id}${m.id}`, [m.range.distance], share);
      const shade = ctx.createRadialGradient(x - r * k * 0.35, y - r * k * 0.4, 0, x, y, r * k);
      shade.addColorStop(0, "rgba(255,255,255,.12)"); shade.addColorStop(1, this._color(ranged.id));
      ctx.lineWidth = 1.6;
      ctx.setLineDash(m.range.same_floor ? [7, 5] : [2, 5]);
      ctx.beginPath(); ctx.arc(x, y, r * k, 0, 7);
      ctx.save(); ctx.globalAlpha = 0.1; ctx.fillStyle = shade; ctx.fill(); ctx.restore();
      ctx.strokeStyle = this._color(ranged.id); ctx.stroke();
      ctx.globalAlpha = 0.45; flat(m.x, m.y, m.z, r); ctx.stroke(); // its equator, which makes it look round
      ctx.globalAlpha = 1;
      ctx.setLineDash([]);
    }
    for (const m of marks) {
      const [x, y] = to(m.x, m.y, m.z), off = this._proxy(m.id)?.online === false;
      ctx.strokeStyle = off ? "#c62f2f" : "#3d5a75"; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(...to(m.x, m.y, m.floor)); ctx.lineTo(x, y); ctx.stroke();
      ctx.beginPath(); ctx.arc(x, y, 6, 0, 7); ctx.fillStyle = "#fff"; ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.arc(x, y, 2, 0, 7); ctx.fillStyle = ctx.strokeStyle; ctx.fill();
      if (m.range) label(metres(m.range.distance), x, y + 17, true);
    }
    people.sort((a, b) => to(a.x, a.y, a.up)[1] - to(b.x, b.y, b.up)[1]);
    for (const { p, x, y, up, floor } of people) {
      const at = to(x, y, up), color = this._color(p.id);
      ctx.globalAlpha = ranged && ranged !== p ? 0.35 : 1;
      ctx.fillStyle = "rgba(0,0,0,.22)"; flat(x, y, floor, 0.28); ctx.fill();
      ctx.strokeStyle = color; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(...to(x, y, floor)); ctx.lineTo(...at); ctx.stroke();
      ctx.beginPath(); ctx.arc(...at, 14, 0, 7); ctx.fillStyle = color; ctx.fill();
      ctx.strokeStyle = "#fff"; ctx.lineWidth = 2; ctx.stroke();
      ctx.font = `600 12px ${getComputedStyle(this).fontFamily}`; ctx.fillStyle = "#fff"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText(initials(p.name), at[0], at[1] + 0.5);
      label(short(p.name), at[0], at[1] - 24);
      ctx.globalAlpha = 1;
      st.hits.push({ id: p.id, x: at[0], y: at[1] });
    }
    return st.moving;
  }

  /* The order of the floors on the Live page */

  _dragCard(grip) {
    const card = grip.closest("[data-card]"), maps = card.parentElement;
    let over = null;
    const move = (e) => {
      const box = (el) => { const b = el.getBoundingClientRect(); return e.clientX >= b.left && e.clientX <= b.right && e.clientY >= b.top && e.clientY <= b.bottom; };
      const target = [...maps.children].find((el) => el !== card && box(el)) || null;
      // Cards differ in size, so the pointer can still be over the same card after they swapped. Don't swap straight back.
      if (target === over) return;
      over = target;
      if (!target) return;
      const cards = [...maps.children];
      target[cards.indexOf(target) > cards.indexOf(card) ? "after" : "before"](card);
    };
    const end = () => {
      for (const [type, fn] of [["pointermove", move], ["pointerup", end], ["pointercancel", end]]) window.removeEventListener(type, fn);
      card.classList.remove("moving");
      this._saveOrder();
    };
    for (const [type, fn] of [["pointermove", move], ["pointerup", end], ["pointercancel", end]]) window.addEventListener(type, fn);
    card.classList.add("moving");
  }

  async _saveOrder() {
    const before = this._config.layout.order, shown = [...this._main.querySelectorAll("[data-card]")].map((el) => el.dataset.card);
    // A floor without a plan has no card. It keeps its place after the others.
    const order = [...shown, ...this._shownFloors().map((f) => f.id).filter((id) => !shown.includes(id))];
    if (order.join() === this._shownFloors().map((f) => f.id).join()) return;
    this._config.layout.order = order;
    this._drawWho();
    try { await this._ws("save_order", { order }); }
    catch (err) {
      this._config.layout.order = before;
      this._toast(`The order could not be saved: ${err?.message || "no answer"}`, true);
      this._render();
    }
  }

  _key(e) {
    const step = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[e.key];
    if (e.target.closest(".stage") && (step || "+=-".includes(e.key))) {
      e.preventDefault();
      if (step) this._turn(step[0] * 0.1, -step[1] * 0.1); else this._turn(0, 0, e.key === "-" ? 1 / 1.25 : 1.25);
      return;
    }
    if (!step) return;
    if (e.target.closest(".grip")) {
      e.preventDefault();
      const card = e.target.closest("[data-card]"), back = step[0] + step[1] < 0, other = back ? card.previousElementSibling : card.nextElementSibling;
      if (!other) return;
      other[back ? "before" : "after"](card);
      card.querySelector(".grip").focus();
      this._saveOrder();
    } else if (e.target.closest(".stackmap")) {
      e.preventDefault();
      const by = e.shiftKey ? 0.5 : 0.05;
      this._shift(step[0] * by, step[1] * by);
      this._placeLayers();
    }
  }

  /* Lining up the plans. Everything here is in metres from the corner of the lowest plan that was lined up. */

  _alignable() { return this._config.floors.filter((f) => f.id !== "_home" && this._plan(f.id)?.metres_per_px); }

  _startAlign() {
    const missing = this._config.floors.find((f) => this._plan(f.id) && !this._plan(f.id).metres_per_px);
    if (this._alignable().length < 2) { this._toast(missing ? `Set the scale of ${missing.name} first.` : "Add plans of at least two floors first.", true); return; }
    this._aligning = { stack: this._config.floors.map((f) => f.id).filter((id) => id !== "_home"), at: JSON.parse(JSON.stringify(this._config.layout.align)), opacity: 55, upper: null };
    this._draft = null;
    this._render();
  }

  _size(floor) { const p = this._plan(floor); return [p.width * p.metres_per_px, p.height * p.metres_per_px]; }

  _renderAlign() {
    const a = this._aligning, name = (id) => esc(this._config.floors.find((f) => f.id === id)?.name || "");
    const ready = a.stack.filter((id) => this._alignable().some((f) => f.id === id)); // from the lowest up
    if (!ready.slice(1).includes(a.upper)) a.upper = ready[1];
    a.lower = ready[ready.indexOf(a.upper) - 1];
    // A plan that was never lined up starts in the middle of the other one.
    const [low, up] = [this._size(a.lower), this._size(a.upper)];
    if (!a.at[a.lower] && !a.at[a.upper]) a.at[a.lower] = [0, 0];
    a.at[a.upper] ??= [0, 1].map((i) => a.at[a.lower][i] + (low[i] - up[i]) / 2);
    a.at[a.lower] ??= [0, 1].map((i) => a.at[a.upper][i] + (up[i] - low[i]) / 2);
    const from = [0, 1].map((i) => Math.min(a.at[a.lower][i], a.at[a.upper][i]) - 1);
    const to = [0, 1].map((i) => Math.max(a.at[a.lower][i] + low[i], a.at[a.upper][i] + up[i]) + 1);
    a.view = { x: from[0], y: from[1], w: to[0] - from[0], h: to[1] - from[1] };
    const layer = (id, cls) => {
      const plan = this._plan(id);
      return `<div class="layer ${cls} map" data-floor="${esc(id)}"><img alt="" draggable="false" data-image="${esc(plan.image)}"><svg viewBox="0 0 ${plan.width} ${plan.height}" preserveAspectRatio="none">${this._roomShapes(plan)}</svg></div>`;
    };
    this._main.innerHTML = `<div class="editor"><section class="card"><h2>Align plans</h2>
        <p class="help">Drag <b>${name(a.upper)}</b> until it sits over <b>${name(a.lower)}</b> as it does in the house. Outside walls, the stairs and chimneys are good to go by. The arrow keys move it 5 cm.</p>
        <div class="stackmap" tabindex="0" role="application" aria-label="Move ${name(a.upper)} with the arrow keys" style="aspect-ratio:${a.view.w}/${a.view.h};--see:${a.opacity / 100}">${layer(a.lower, "lower")}${layer(a.upper, "upper")}</div>
        <label class="gap">How solid ${name(a.upper)} looks<input type="range" data-field="opacity" min="15" max="100" value="${a.opacity}"></label></section>
      <section class="card side"><h2>Floors</h2><p class="hint">Top floor first. Choose the one to line up with the floor below it.</p>
        <ul class="list">${[...a.stack].reverse().map((id, i, all) => `<li class="${id === a.upper ? "sel" : ""}">${ready.slice(1).includes(id)
          ? `<button class="grow" data-act="alignfloor" data-id="${esc(id)}">${name(id)} <small>${ready.indexOf(id) && `over ${name(ready[ready.indexOf(id) - 1])}`}</small></button>`
          : `<span class="grow">${name(id)}${ready.includes(id) ? "" : ` <small>${this._plan(id) ? "no scale yet" : "no plan"}</small>`}</span>`}
          <button class="ic" data-act="raise" data-id="${esc(id)}" ${i ? "" : "disabled"} aria-label="Move ${name(id)} up">${icon("up")}</button><button class="ic" data-act="lower" data-id="${esc(id)}" ${i < all.length - 1 ? "" : "disabled"} aria-label="Move ${name(id)} down">${icon("down")}</button></li>`).join("")}</ul>
        <div class="row"><button class="btn go" data-act="alignsave">Save</button><button class="btn" data-act="alignquit">Cancel</button></div>
        <p class="hint gap">Once the plans are aligned, proxies on the floor above and below help to place people. The room always comes from Bermuda, so this makes the spot in the room better, not the choice of room.</p></section></div>`;
    this._placeLayers();
    this._loadImages();
  }

  _placeLayers() {
    const a = this._aligning, v = a.view;
    for (const el of this._main.querySelectorAll(".layer")) {
      const id = el.dataset.floor, [w, h] = this._size(id), [x, y] = a.at[id];
      el.style.cssText = `left:${((x - v.x) / v.w) * 100}%;top:${((y - v.y) / v.h) * 100}%;width:${(w / v.w) * 100}%;height:${(h / v.h) * 100}%`;
    }
  }

  _shift(dx, dy) {
    const a = this._aligning;
    // Floors further up were lined up with this one, so they move along.
    for (const id of a.stack.slice(a.stack.indexOf(a.upper))) if (a.at[id]) a.at[id] = [a.at[id][0] + dx, a.at[id][1] + dy];
  }

  _alignDown(e) {
    e.preventDefault();
    const box = this._main.querySelector(".stackmap"), a = this._aligning;
    box.focus({ preventScroll: true });
    let [x, y] = [e.clientX, e.clientY];
    const move = (m) => {
      const perPx = a.view.w / box.clientWidth;
      this._shift((m.clientX - x) * perPx, (m.clientY - y) * perPx);
      [x, y] = [m.clientX, m.clientY];
      if (this._aligning === a && box.isConnected) this._placeLayers();
    };
    const end = () => { for (const [type, fn] of [["pointermove", move], ["pointerup", end], ["pointercancel", end]]) box.removeEventListener(type, fn); };
    for (const [type, fn] of [["pointermove", move], ["pointerup", end], ["pointercancel", end]]) box.addEventListener(type, fn);
    box.setPointerCapture(e.pointerId);
  }

  async _saveAlign() {
    const { stack, at } = this._aligning;
    const align = Object.fromEntries(Object.entries(at).filter(([id]) => this._alignable().some((f) => f.id === id)).map(([id, p]) => [id, p.map((v) => Math.round(v * 1000) / 1000)]));
    try {
      await this._ws("save_alignment", { stack, align });
      this._aligning = null;
      this._toast("The plans are aligned.");
      await this._loadConfig();
    } catch (err) { this._toast(`That could not be saved: ${err?.message || "no answer"}`, true); }
  }

  /* Calibration wizard */

  async _renderWizard() {
    const w = this._wizard;
    if (!w) {
      this._main.innerHTML = `<div class="calgrid"><div><section class="card"><h2>Proxy Calibration</h2>
        <p>Every proxy hears a little better or worse than the next one. The wizard measures that with your phone, so that Bermuda's distances match your home.</p>
        <p class="hint">Allow about a minute for each proxy. Nothing changes in Bermuda until you save at the end, and you can go back afterwards.</p>
        <div id="current"></div><div class="row"><button class="btn go" data-act="wstart">Start</button></div></section>
        <section class="card"><h2>Fine Tune</h2>
        <p>Show Room Radar where a phone really is. It remembers how the proxies hear a phone there, and puts anybody who is heard the same way in that room.</p>
        <p class="hint">Add a pin or two in every room, and more where it gets things wrong. Where no pin fits well, it works as before. If you move a proxy, its older pins stop counting.</p>
        <div id="pins"></div><div class="row"><button class="btn go" data-act="pnew">Add a pin</button></div>
        <h3>Attenuation</h3>
        <p class="hint">How fast the signal fades in your home. Your pins are spots at known distances from the proxies, so they can work it out, walls and all.</p>
        <div id="fade"></div><div class="row"><button class="btn" data-act="fade">Calculate attenuation</button></div></section></div>
        <div><section class="card"><h2>Device Calibration</h2>
        <p>Some phones and watches send a weaker or stronger signal than others, so they seem further away or closer than they are. This measures one device and corrects its distance to every proxy.</p>
        <p class="hint">Do Proxy Calibration first. This rarely changes which room somebody is in, but it helps a phone that keeps dropping out because it seems too far away.</p>
        <div id="phones"></div></section>
        <section class="card"><h2>Confidence</h2>
        <p>How well each pinned spot is told apart from other rooms, when it is checked against your other pins.</p>
        <p class="legend"><span>Mixed up</span><i></i><span>Told apart</span><b></b><span>Not known yet</span></p>
        <div id="confidence"></div></section></div></div>`;
      this._drawPhones();
      this._drawPins();
      try {
        const now = await this._ws("calibration");
        const box = this._main.querySelector("#current");
        if (box) box.innerHTML = `<h3>In use now</h3>${this._valuesTable(now)}${now.can_undo ? `<button class="btn small" data-act="wundo">Go back to the previous calibration</button>` : ""}`;
      } catch (err) {
        const box = this._main.querySelector("#current");
        if (box) box.innerHTML = `<p class="warntext">${esc(err?.message || "Bermuda's calibration could not be read.")}</p>`;
      }
      return;
    }
    if (w.pin) { this._main.innerHTML = `<section class="card narrow">${this._pinStep()}</section>`; this._loadImages(); return; }
    if (w.device) { this._main.innerHTML = `<section class="card narrow">${this._deviceStep()}</section>`; return; }
    const names = [["phone", "Phone"], ["near", "One metre"], ["far", "Further away"], ["review", "Save"], ["check", "Check"]];
    const at = names.findIndex(([id]) => id === w.step);
    this._main.innerHTML = `<section class="card narrow"><ol class="progress">${names.map(([, n], i) => `<li class="${i < at ? "done" : i === at ? "now" : ""}" ${i === at ? `aria-current="step"` : ""}>${n}</li>`).join("")}</ol>${this[`_step_${w.step}`]()}</section>`;
    if (w.step === "check") this._drawCheckNow();
  }

  async _drawPins() {
    let html;
    try {
      const { pins } = await this._ws("pins");
      this._pinList = pins;
      const who = (id) => this._live.people.find((p) => p.id === id)?.name || "A device";
      html = pins.length ? this._pinListHtml(pins, who) : `<p class="hint">No pins yet.</p>`;
    } catch (err) { html = `<p class="warntext">${esc(err?.message || "The pins could not be read.")}</p>`; }
    const box = this._main.querySelector("#pins");
    if (box) box.innerHTML = html;
    const map = this._main.querySelector("#confidence");
    if (map) { map.innerHTML = this._confidenceHtml(); this._loadImages(); }
  }

  /* Asks what attenuation the pins point to. Nothing is saved until the button under the answer is tapped. */
  async _calculateFade() {
    let html;
    try {
      const r = await this._ws("propose_attenuation");
      const have = `${r.pins === 1 ? "1 pin" : `${r.pins} pins`}`;
      const errors = r.error_now == null ? "" : `<p>With your ${have}, distances are typically out by <b>${metres(r.error_now)}</b> now and <b>${metres(r.error_then)}</b> with ${r.suggested.toFixed(1)}.</p>`;
      if (r.verdict === "few") html = `<p class="warntext">There aren't enough pins to go on: ${have} so far. Add at least 8, spread around the house.</p>`;
      else if (r.verdict === "unlikely") html = `<p class="warntext">The pins point to a value that no home is likely to have, so nothing is suggested. Check that the plans' scale and the proxies' places and heights are right, and delete any pin that is in the wrong spot.</p>`;
      else if (r.verdict === "same") html = `<p><b>Keep ${r.current}.</b> Another value wouldn't make the distances clearly better.</p>${errors}`;
      else html = `<p>Now <b>${r.current}</b>, suggested <b>${r.suggested.toFixed(1)}</b>.</p>${errors}
        <p class="hint">Saving restarts Bermuda for a few seconds. Your pins, proxy corrections and device calibrations stay right, so none need redoing. To undo it, use Go back to the previous calibration, under Proxy Calibration. Readings taken further away in that wizard would replace this value.</p>
        <div class="row"><button class="btn go" data-act="fsave" data-id="${r.suggested}">Save ${r.suggested.toFixed(1)} to Bermuda</button></div>`;
    } catch (err) { html = `<p class="warntext">${esc(err?.message || "The attenuation could not be worked out.")}</p>`; }
    const box = this._main.querySelector("#fade");
    if (box) box.innerHTML = html;
  }

  /* Pins by room, lowest number first. Each number is the one on that pin's dot on the plans. */
  _pinListHtml(pins, who) {
    const rooms = new Map();
    for (const p of [...pins].sort((a, b) => a.n - b.n)) {
      const key = p.room ? `${p.floor_id} ${p.room_id}` : "";
      if (!rooms.has(key)) rooms.set(key, { name: p.room, pins: [] });
      rooms.get(key).pins.push(p);
    }
    const tally = (list) => { const tested = list.filter((p) => p.right != null); return { tested: tested.length, right: tested.filter((p) => p.right).length, unclear: tested.filter((p) => !p.right && !p.reads).length }; };
    const verdict = (p) => (p.right == null ? (p.checked === false ? ". Only pin in this room, so it can't be tested" : "") : p.right ? ". Reads right" : p.reads ? `. <span class="warntext">Reads as ${esc(p.reads)}</span>` : `. <span class="warntext">No clear match</span>`);
    const all = tally(pins);
    const total = all.tested ? `<p><b>${all.right} of ${all.tested}</b> tested pins read as their own room.</p><p class="hint">Each pin is matched against all the others, using every proxy it recorded. ${all.tested - all.right - all.unclear} read as another room, and ${all.unclear} match none clearly, so Bermuda decides there.</p>` : "";
    const row = (p, room) => `<li><span class="pinno" style="--c:${pinColour(p.score)}">${p.n}</span><span class="grow">${esc(who(p.person))} <small>${ago(Date.now() / 1000 - p.at)}${verdict(p)}${p.stale ? `. <span class="warntext">A proxy has moved since, so it no longer counts.</span>` : ""}</small></span><button class="ic" data-act="pdelete" data-id="${esc(p.id)}" aria-label="Delete pin ${p.n}${room ? ` in ${esc(room)}` : ""}">${icon("trash")}</button></li>`;
    // Rooms by name, and pins that are in no room last.
    return total + [...rooms.values()].sort((a, b) => !a.name - !b.name || String(a.name).localeCompare(String(b.name)))
      .map((r) => [r, tally(r.pins)]).map(([r, t]) => `<h4 class="pinroom">${esc(r.name || "Not in a room")} <small>${r.pins.length === 1 ? "1 pin" : `${r.pins.length} pins`}${t.tested ? `, ${t.right} of ${t.tested} right` : ""}</small></h4><ul class="list phones">${r.pins.map((p) => row(p, r.name)).join("")}</ul>`).join("");
  }

  /* A numbered dot for each pin. Pins too close to tell apart are set out side by side, so every number shows. */
  _pinDots(floor) {
    const plan = this._plan(floor), near = plan.width * 0.05, heaps = [];
    for (const p of this._pinList.filter((q) => q.floor_id === floor).sort((a, b) => a.n - b.n)) {
      const heap = heaps.find((h) => Math.hypot(h[0].x - p.x, h[0].y - p.y) < near);
      if (heap) heap.push(p);
      else heaps.push([p]);
    }
    return heaps.map((heap) => {
      const x = heap.reduce((sum, p) => sum + p.x, 0) / heap.length, y = heap.reduce((sum, p) => sum + p.y, 0) / heap.length;
      return heap.map((p, i) => `<span class="pindot" style="${this._at(plan, x, y)};--c:${pinColour(p.score)};--dx:${(i - (heap.length - 1) / 2) * 21}px" title="Pin ${p.n}, ${esc(p.room || "not in a room")}${p.stale ? ", out of date" : p.checked === false ? ", only pin in this room" : ""}">${p.n}</span>`).join("");
    }).join("");
  }

  /* Each floor, coloured around its pins by how far they can be trusted. Colour stops at the walls, and fades out
     where there is no pin near, because nothing is known there. */
  _confidenceHtml() {
    const floors = this._config.floors.filter((f) => this._plan(f.id)?.rooms.length);
    if (!floors.length) return `<p class="hint">Draw your rooms under Floor plans first.</p>`;
    const wanting = [];
    const maps = floors.map((f, n) => {
      const plan = this._plan(f.id), reach = plan.metres_per_px ? CONF_REACH / plan.metres_per_px : plan.width / 6;
      const points = (r) => r.points.map((p) => p.join(",")).join(" ");
      const rooms = plan.rooms.map((r, i) => {
        const pins = this._pinList.filter((p) => p.floor_id === f.id && p.room_id === r.id && p.score != null);
        if (pins.length < 2) wanting.push(`${this._roomName(r)} (${pins.length ? "1 pin" : "none"})`);
        // The least trusted is drawn last, so that a good pin close by doesn't hide it.
        const spots = [...pins].sort((a, b) => b.score - a.score).map((p, j) => `<radialGradient id="g${n}-${i}-${j}"><stop offset="0" stop-color="${pinColour(p.score)}" stop-opacity=".9"/><stop offset=".55" stop-color="${pinColour(p.score)}" stop-opacity=".65"/><stop offset="1" stop-color="${pinColour(p.score)}" stop-opacity="0"/></radialGradient><circle cx="${p.x}" cy="${p.y}" r="${reach.toFixed(0)}" fill="url(#g${n}-${i}-${j})" clip-path="url(#c${n}-${i})"/>`).join("");
        return `<clipPath id="c${n}-${i}"><polygon points="${points(r)}"/></clipPath><polygon class="unknown" points="${points(r)}"/>${spots}<polygon class="edge" points="${points(r)}"/>`;
      }).join("");
      return `<h3>${esc(f.name)}</h3><div class="map conf" data-floor="${esc(f.id)}" style="aspect-ratio:${plan.width}/${plan.height}"><img alt="Floor plan coloured by confidence" draggable="false" data-image="${esc(plan.image)}"><svg viewBox="0 0 ${plan.width} ${plan.height}" preserveAspectRatio="none">${rooms}</svg><div class="over">${this._roomLabels(plan)}${this._pinDots(f.id)}</div></div>`;
    }).join("");
    return `${maps}${wanting.length ? `<p class="hint">Add pins to check these rooms properly: ${wanting.map(esc).join(", ")}.</p>` : ""}`;
  }

  _pinStep() {
    const w = this._wizard, home = this._live.people.filter((p) => p.home);
    const floors = this._config.floors.filter((f) => this._plan(f.id)?.rooms.length);
    if (!floors.length) return `<h2>Add a pin</h2><p>Draw your rooms under Floor plans first.</p><div class="row"><button class="btn" data-act="wquit">Back</button></div>`;
    w.floor ||= floors[0].id;
    const plan = this._plan(w.floor), busy = w.progress != null;
    return `<h2>Add a pin</h2><p>Leave the phone where it is, tap that spot on the plan, then record for a minute.</p>
      ${w.error ? `<p class="warntext">${esc(w.error)}</p>` : ""}
      ${home.length ? `<div class="choices">${home.map((p) => `<button class="btn${w.phone === p.id ? " go" : ""}" data-act="pphone" data-id="${esc(p.id)}" aria-pressed="${w.phone === p.id}" ${busy ? "disabled" : ""}>${esc(p.name)}</button>`).join("")}</div>` : `<p class="warntext">Bermuda doesn't hear any tracked phone right now.</p>`}
      <div class="choices">${floors.map((f) => `<button class="btn small${w.floor === f.id ? " go" : ""}" data-act="pfloor" data-id="${esc(f.id)}" ${busy ? "disabled" : ""}>${esc(f.name)}</button>`).join("")}</div>
      <div class="map pinmap" data-floor="${esc(w.floor)}" data-act="pspot" style="aspect-ratio:${plan.width}/${plan.height}"><img alt="Floor plan: tap where the phone is" draggable="false" data-image="${esc(plan.image)}"><svg viewBox="0 0 ${plan.width} ${plan.height}" preserveAspectRatio="none">${this._roomShapes(plan)}</svg>${this._proxyMarks(plan)}${this._pinDots(w.floor)}${w.spot ? `<span class="pinned" style="${this._at(plan, w.spot[0], w.spot[1])}">✕</span>` : ""}</div>
      ${busy ? `<div class="measure"><progress max="100" value="${w.progress}"></progress><p>Recording. Leave the phone where it is.</p></div>` : ""}
      <div class="row"><button class="btn go" data-act="precord" ${w.phone && w.spot && !busy ? "" : "disabled"}>Record for one minute</button><button class="btn" data-act="wquit">Cancel</button></div>`;
  }

  async _recordPin() {
    const w = this._wizard, seen = {}, started = Date.now();
    let looks = 0;
    w.error = null;
    w.progress = 0;
    this._renderWizard();
    while (this._wizard === w && Date.now() - started < PIN_MS) {
      try {
        const person = (await this._ws("live")).people.find((p) => p.id === w.phone);
        looks++;
        for (const r of person?.readings || []) if (r.rssi != null) (seen[r.proxy] ||= []).push(r.rssi);
      } catch { /* one missed look doesn't matter */ }
      if (this._wizard !== w) return;
      w.progress = Math.min(100, Math.round((100 * (Date.now() - started)) / PIN_MS));
      const bar = this._main.querySelector(".measure progress");
      if (bar) bar.value = w.progress;
      await new Promise((r) => setTimeout(r, SAMPLE_MS));
    }
    if (this._wizard !== w) return;
    // A proxy that only caught it now and then is left out.
    const signal = Object.fromEntries(Object.entries(seen).filter(([, v]) => v.length > looks / 2).map(([p, v]) => [p, v.sort((a, b) => a - b)[v.length >> 1]]));
    w.progress = null;
    try {
      if (Object.keys(signal).length < 2) throw new Error("Fewer than two proxies heard this phone, so there is no pattern to remember.");
      await this._ws("add_pin", { person: w.phone, floor_id: w.floor, x: w.spot[0], y: w.spot[1], signal });
      this._toast("Pin saved.");
      this._wizard = null;
    } catch (err) { w.error = err?.message || "That could not be saved."; }
    if (this._tab === "calibrate") this._renderWizard();
  }

  async _drawPhones() {
    let html;
    try {
      const { shared, phones } = await this._ws("phones");
      const known = this._live.people.filter((p) => phones[p.id]).sort((a, b) => a.name.localeCompare(b.name));
      const value = (v) => (v ? `${v} dBm` : `${shared} dBm, like the rest`);
      html = known.length ? `<ul class="list phones">${known.map((p) => {
        const { ref_power: own, previous, can_change: ok } = phones[p.id];
        return `<li><span class="grow">${esc(p.name)} <small>${value(own)}${ok ? "" : `. <span class="warntext">Its calibration setting is switched off in Bermuda: enable it on the device.</span>`}</small></span>
          ${previous != null && previous !== own ? `<button class="btn small" data-act="dset" data-id="${esc(p.id)}" data-value="${previous}" ${ok ? "" : "disabled"} title="${value(previous)}">Undo</button>` : ""}
          <button class="btn small" data-act="dstart" data-id="${esc(p.id)}" ${ok && p.home ? "" : "disabled"}>${p.home ? "Measure" : "Away"}</button></li>`;
      }).join("")}</ul>` : `<p class="hint">Bermuda isn't tracking any phones yet.</p>`;
    } catch (err) { html = `<p class="warntext">${esc(err?.message || "Bermuda's settings could not be read.")}</p>`; }
    const box = this._main.querySelector("#phones");
    if (box) box.innerHTML = html;
  }

  _deviceStep() {
    const w = this._wizard, name = esc(this._live.people.find((p) => p.id === w.phone)?.name || "this device"), r = w.proposal;
    const online = this._live.proxies.filter((p) => p.online), next = w.measuring?.proxy || online.find((p) => !w.near[p.id])?.id;
    const done = Object.entries(w.near);
    const change = r && Math.round(Math.abs(r.factor - 1) * 100);
    const warn = { disagree: "The proxies don't agree about this device. Measure again, or do Proxy Calibration first.", large: "That is a large difference, which usually means a bad measurement. Check that it was one metre away with nothing in between, and measure again." };
    return `<h2>Measure ${name}</h2><p>Put ${name} one metre from a proxy, with nothing in between and its screen on. Then press Measure and leave it there.</p>
      ${w.error ? `<p class="warntext">${esc(w.error)}</p>` : ""}
      ${w.measuring ? this._measureBox() : `<form data-form="device"><label>Which proxy is it next to?<select name="proxy">${online.map((p) => `<option value="${esc(p.id)}" ${p.id === next ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select></label><button class="btn${done.length ? "" : " go"}">Measure</button></form>`}
      ${done.length ? `<ul class="list">${done.map(([id, m]) => `<li><span class="grow">${esc(this._proxyName(id))} <small>${this._result(m)}</small></span><button class="ic" data-act="ddrop" data-id="${esc(id)}" aria-label="Remove" ${w.measuring ? "disabled" : ""}>${icon("cross")}</button></li>`).join("")}</ul>${done.length < 2 ? `<p class="hint">A second proxy makes this more reliable.</p>` : ""}` : ""}
      ${r && !w.measuring ? `${r.warnings.map((x) => `<p class="warntext">${warn[x]}</p>`).join("")}
        <table><thead><tr><th></th><th scope="col">Now</th><th scope="col">New</th></tr></thead><tbody><tr><th scope="row">Signal at one metre</th><td>${r.current || r.shared} dBm</td><td class="${r.current === r.proposed ? "" : "new"}">${r.proposed || r.shared} dBm</td></tr></tbody></table>
        <p>${change ? `Its distances become ${change}% ${r.factor < 1 ? "shorter" : "longer"}.` : "Its distances stay as they are."}</p>` : ""}
      <div class="row"><button class="btn go" data-act="dsave" ${r && !w.measuring && !w.busy && r.current !== r.proposed ? "" : "disabled"}>Save to Bermuda</button><button class="btn" data-act="wquit">${r && r.current === r.proposed ? "Done" : "Cancel"}</button></div>`;
  }

  async _proposeDevice() {
    const w = this._wizard, near = Object.entries(w.near).map(([p, m]) => [p, m.rssi]);
    w.proposal = null;
    if (near.length) {
      try { w.proposal = await this._ws("propose_phone", { person: w.phone, one_metre: Object.fromEntries(near) }); }
      catch (err) { w.error = err?.message || "Home Assistant didn't answer."; }
    }
    if (this._wizard === w && this._tab === "calibrate") this._renderWizard();
  }

  async _saveDevice(person, ref_power) {
    try {
      await this._ws("save_phone", { person, ref_power });
      this._toast("Saved. Bermuda uses it from now on.");
      return true;
    } catch (err) { this._toast(`Not saved: ${err?.message || "no answer"}`, true); return false; }
  }

  _valuesTable(now, next) {
    const rows = this._live.proxies.map((p) => [esc(p.name), now.offsets[p.id] ?? 0, next?.offsets[p.id] ?? 0]);
    const row = (name, a, b, unit = "") => `<tr><th scope="row">${name}</th><td>${a}${unit}</td>${next ? `<td class="${a === b ? "" : "new"}">${b}${unit}</td>` : ""}</tr>`;
    return `<table>${next ? `<thead><tr><th></th><th scope="col">Now</th><th scope="col">New</th></tr></thead>` : ""}<tbody>
      ${row("Signal at one metre", now.ref_power, next?.ref_power, " dBm")}${row("How fast the signal fades", now.attenuation, next?.attenuation)}
      ${rows.map(([n, a, b]) => row(`${n} correction`, signed(a), signed(b), " dB")).join("")}</tbody></table>`;
  }

  _step_phone() {
    const home = this._live.people.filter((p) => p.home);
    return `<h2>Which phone are you holding?</h2><p>Use the phone you carry most. Keep it with you for the whole wizard.</p>
      ${home.length ? `<div class="choices">${home.map((p) => `<button class="btn" data-act="wphone" data-id="${esc(p.id)}">${esc(p.name)}</button>`).join("")}</div>` : `<p class="warntext">Bermuda doesn't hear any tracked phone right now. Check that Bluetooth is on.</p>`}
      <div class="row"><button class="btn" data-act="wquit">Cancel</button></div>`;
  }

  _measureBox() {
    const m = this._wizard.measuring;
    if (!m) return "";
    return `<div class="measure"><progress max="100" value="${m.progress || 0}"></progress><p>${m.count ? `${m.count} signals so far. Stay where you are.` : "Listening. Stay where you are."}</p><button class="btn small" data-act="wstop">Stop</button></div>`;
  }

  _result(m) {
    const shaky = m.spread > 10;
    return `<span class="${shaky ? "warntext" : ""}">${Math.round(m.rssi)} dBm${shaky ? ", unsteady: measure again if you can" : ""}</span>`;
  }

  _step_near() {
    const w = this._wizard, list = this._live.proxies;
    const next = list.find((p) => p.online && !w.near[p.id] && !w.skipped.has(p.id));
    const current = w.measuring?.proxy || w.picked || next?.id;
    const count = Object.keys(w.near).length;
    return `<h2>${current ? `Stand one metre from ${esc(this._proxyName(current))}` : "That was the last proxy"}</h2>
      ${current ? `<p>Hold the phone the way you normally do, with nothing between it and the proxy. Then press Measure and stand still.</p>` : ""}
      ${w.error ? `<p class="warntext">${esc(w.error)}</p>` : ""}
      ${w.measuring ? this._measureBox() : current ? `<div class="row"><button class="btn go" data-act="wmeasure" data-id="${esc(current)}">Measure</button><button class="btn" data-act="wskip" data-id="${esc(current)}">Skip</button></div>` : ""}
      <ul class="list">${list.map((p) => `<li class="${p.id === current ? "sel" : ""}"><button class="grow" data-act="wpick" data-id="${esc(p.id)}" ${p.online && !w.measuring ? "" : "disabled"}>${esc(p.name)} <small>${w.near[p.id] ? this._result(w.near[p.id]) : !p.online ? "offline" : w.skipped.has(p.id) ? "skipped" : ""}</small></button>${w.near[p.id] ? icon("check") : ""}</li>`).join("")}</ul>
      ${count && list.some((p) => !w.near[p.id]) ? `<p class="hint">Proxies you leave out keep the correction they have.</p>` : ""}
      <div class="row"><button class="btn go" data-act="wstep" data-id="far" ${count && !w.measuring ? "" : "disabled"}>Next</button><button class="btn" data-act="wquit">Cancel</button></div>`;
  }

  _step_far() {
    const w = this._wizard, measured = this._live.proxies.filter((p) => w.near[p.id]);
    return `<h2>Now stand further away</h2><p>This shows how fast the signal fades in your home. Stand 3 to 6 metres from a proxy, in the same room if you can, and measure the distance with a tape or by the floor plan. One or two of these is enough.</p>
      ${w.error ? `<p class="warntext">${esc(w.error)}</p>` : ""}
      ${w.measuring ? this._measureBox() : `<form data-form="far"><label>Proxy<select name="proxy">${measured.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("")}</select></label>
        <label>Distance in metres<input name="distance" type="number" inputmode="decimal" step="any" min="2" max="30" required></label><button class="btn go">Measure</button></form>`}
      ${w.far.length ? `<ul class="list">${w.far.map((m, i) => `<li><span class="grow">${metres(m.distance)} from ${esc(this._proxyName(m.proxy))} <small>${this._result(m)}</small></span><button class="ic" data-act="wdrop" data-id="${i}" aria-label="Remove">${icon("cross")}</button></li>`).join("")}</ul>` : ""}
      <div class="row"><button class="btn go" data-act="wreview" ${w.measuring ? "disabled" : ""}>${w.far.length ? "Next" : "Skip this step"}</button><button class="btn" data-act="wstep" data-id="near" ${w.measuring ? "disabled" : ""}>Back</button></div>`;
  }

  _step_review() {
    const w = this._wizard, { current, proposed } = w.proposal;
    const warnings = proposed.warnings.map((x) => {
      const [kind, id] = x.split(":");
      return kind === "large_offset" ? `${this._proxyName(id)} needs a large correction, which usually means a bad measurement. Measure it again from one metre, with nothing between the phone and the proxy.` : "The measurement further away didn't fit, so the fading stays as it is. Check the distance you typed.";
    });
    return `<h2>Save this to Bermuda?</h2>${warnings.map((t) => `<p class="warntext">${esc(t)}</p>`).join("")}
      ${w.proposal.phone_ref_power ? `<p class="hint">This phone has its own signal strength in Bermuda (${w.proposal.phone_ref_power} dBm), so the corrections are worked out against that.</p>` : ""}
      ${this._valuesTable(current, proposed)}
      <p class="hint">Bermuda restarts when you save, so everyone disappears for a few seconds. Its other settings stay as they are.</p>
      <div class="row"><button class="btn go" data-act="wsave" ${w.busy ? "disabled" : ""}>Save</button><button class="btn" data-act="wstep" data-id="far">Back</button><button class="btn" data-act="wquit">Don't save</button></div>`;
  }

  _checkAreas() {
    const ids = [...new Set(this._live.proxies.map((p) => p.area_id).filter(Boolean))];
    return ids.sort((a, b) => this._areaName(a).localeCompare(this._areaName(b)));
  }

  _step_check() {
    const w = this._wizard, wrong = Object.values(w.checked).filter((c) => !c.ok).length;
    return `<h2>Saved. Now walk around</h2><p>Go into a room and press its button. Room Radar waits until Bermuda agrees, for up to 45 seconds.</p><p id="now" class="now"></p>
      <ul class="list">${this._checkAreas().map((id) => {
        const c = w.checked[id];
        return `<li><span class="grow">${esc(this._areaName(id))} <small class="${c && !c.ok ? "warntext" : ""}">${w.checking === id ? "waiting…" : c ? (c.ok ? "right" : `Bermuda said ${c.said ? esc(this._areaName(c.said)) : "no room"}`) : ""}</small></span>${c?.ok ? icon("check") : ""}<button class="btn small" data-act="wcheck" data-id="${esc(id)}" ${w.checking ? "disabled" : ""}>I'm here</button></li>`;
      }).join("")}</ul>
      ${wrong ? `<p class="hint">If a room keeps losing to the one above or below it, move its proxy away from the ceiling, or lower the other proxy's maximum radius: Bermuda has a setting for that on each proxy's device.</p>` : ""}
      <div class="row"><button class="btn go" data-act="wdone">Done</button></div>`;
  }

  _drawCheckNow() {
    const el = this._main.querySelector("#now"), p = this._live.people.find((x) => x.id === this._wizard.phone);
    if (el) el.innerHTML = p ? `Bermuda says ${esc(p.name)} is in: <b>${p.area_id ? esc(this._areaName(p.area_id)) : p.home ? "no room" : "away"}</b>` : "Waiting for Bermuda to start again…";
  }

  _stopMeasuring() { this._measureRun = null; if (this._wizard) { this._wizard.measuring = null; this._wizard.checking = null; } }

  /* Collects new signals until there are enough. Returns null if it was stopped. */
  async _measure(proxy) {
    const w = this._wizard, run = (this._measureRun = {}), started = Date.now(), seen = new Map();
    let from = null;
    w.error = null;
    w.measuring = { proxy, count: 0, progress: 0 };
    this._renderWizard();
    const live = () => this._measureRun === run && this._wizard === w;
    let failed = null;
    while (live()) {
      try {
        const { samples } = await this._ws("sample", { person: w.phone, proxy });
        // Signals from before the button was pressed are from somewhere else.
        from ??= Math.max(-1, ...samples.map(([stamp]) => stamp));
        for (const [stamp, rssi] of samples) if (stamp > from) seen.set(stamp, rssi);
        failed = null;
      } catch (err) { failed = err?.message || "Home Assistant didn't answer."; }
      const spent = Date.now() - started;
      if (!live()) return null;
      if (spent >= MEASURE_MAX_MS || (spent >= MEASURE_MIN_MS && seen.size >= MEASURE_WANT)) break;
      w.measuring.count = seen.size;
      w.measuring.progress = Math.round(100 * Math.max(spent / MEASURE_MAX_MS, Math.min(spent / MEASURE_MIN_MS, seen.size / MEASURE_WANT)));
      if (this._tab === "calibrate") {
        const box = this._main.querySelector(".measure");
        if (box) box.outerHTML = this._measureBox();
      }
      await new Promise((r) => setTimeout(r, SAMPLE_MS));
    }
    if (!live()) return null;
    this._measureRun = null;
    w.measuring = null;
    const signals = [...seen.values()];
    if (signals.length < MEASURE_NEED) {
      w.error = failed || `${this._proxyName(proxy)} heard this phone only ${signals.length} time${signals.length === 1 ? "" : "s"}. Keep the phone's screen on, check that Bluetooth is on, and try again.`;
      return null;
    }
    return { rssi: median(signals), spread: spread(signals) };
  }

  async _checkRoom(area) {
    const w = this._wizard, run = (this._measureRun = {}), started = Date.now();
    w.checking = area;
    this._renderWizard();
    let said = null;
    while (this._measureRun === run && Date.now() - started < CHECK_MAX_MS) {
      said = this._live.people.find((p) => p.id === w.phone)?.area_id ?? null;
      if (said === area) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (this._measureRun !== run || this._wizard !== w) return;
    this._measureRun = null;
    w.checking = null;
    w.checked[area] = { ok: said === area, said };
    if (this._tab === "calibrate") this._renderWizard();
  }

  /* Input */

  async _click(e) {
    const el = e.target.closest?.("[data-act]");
    if (!el || el.disabled) return;
    const { act, id } = el.dataset, plan = this._config?.plans[this._floor], w = this._wizard;
    const go = (tab) => { this._aligning = null; this._tab = tab; this._draft = null; this._selected = null; this._placing = null; this._corner = null; this._tracing = false; this._render(); };
    switch (act) {
      case "menu": this.dispatchEvent(new Event("hass-toggle-menu", { bubbles: true, composed: true })); break;
      case "retry": this._loadConfig(); break;
      case "reload": location.reload(); break;
      case "tab": go(id); break;
      case "setup": {
        const f = this._config.floors, unfinished = { scale: (p) => !p?.metres_per_px, rooms: (p) => !p?.rooms.length, proxies: () => false }[el.dataset.mode];
        this._floor = (f.find((x) => unfinished(this._plan(x.id))) || f.find((x) => this._plan(x.id)) || f[0])?.id ?? null;
        this._mode = el.dataset.mode;
        go("plans");
        break;
      }
      case "hidden": this._showHidden = !this._showHidden; this._drawWho(); break;
      case "rlines":
      case "rhere": {
        if (act === "rlines") this._rangeLines = !!id; else this._rangeHere = !!id;
        for (const b of el.parentElement.children) b.setAttribute("aria-pressed", String(b === el));
        this._drawPeople(); this._drawStage();
        break;
      }
      case "unfold": if (!this._ranging) { this._open.has(id) ? this._open.delete(id) : this._open.add(id); this._drawWho(); break; } // else choose this person
      // falls through
      case "range":
        if (!this._ranging) break;
        this._rangeFor = this._rangeFor === id ? null : id;
        this._open = new Set(this._rangeFor ? [id] : []);
        this._drawPeople(); this._drawStage(); this._drawWho();
        break;
      case "view":
        this._is3d = id === "3d";
        try { localStorage.setItem(VIEW_KEY, this._is3d ? "1" : "0"); } catch { /* private browsing: it just isn't remembered */ }
        this._render();
        this._main.querySelector(`[data-act=view][data-id="${id}"]`)?.focus();
        break;
      case "only":
        this._only = id || null;
        for (const b of this._main.querySelectorAll("[data-act=only]")) b.setAttribute("aria-pressed", b.dataset.id === id);
        this._drawStage();
        break;
      case "zoom": this._turn(0, 0, Number(id)); break;
      case "front": this._cam = { ...FIRST_VIEW }; this._drawStage(); break;
      case "goalign": go("plans"); this._startAlign(); break;
      case "align": this._startAlign(); break;
      case "alignfloor": this._aligning.upper = id; this._renderAlign(); break;
      case "raise": case "lower": {
        const s = this._aligning.stack, i = s.indexOf(id), j = i + (act === "raise" ? 1 : -1);
        [s[i], s[j]] = [s[j], s[i]];
        this._renderAlign();
        break;
      }
      case "alignsave": this._saveAlign(); break;
      case "alignquit": this._aligning = null; this._render(); break;
      case "person": this._personDialog(id); break;
      case "close": this._dialog.close(); break;

      case "floor": this._floor = id; this._corner = null; this._tracing = false; this._mode = "scale"; this._draft = null; this._selected = null; this._placing = null; this._render(); break;
      case "mode": this._mode = id; this._corner = null; this._tracing = false; this._draft = null; this._selected = null; this._placing = null; this._renderEditor(); break;
      case "cancel": this._draft = null; this._drawEditor(); this._drawSide(); break;
      case "finish": this._addRoom(this._draft.points); break;
      case "colour": this._paintRoom(id, el.dataset.colour); break;
      case "trace": this._tracing = !this._tracing; this._draft = null; this._selected = null; this._corner = null; this._drawEditor(); this._drawSide(); break;
      case "delcorner": {
        const points = plan.rooms.find((r) => r.id === this._selected)?.points;
        if (!points || points.length <= 3 || this._corner == null) break;
        points.splice(this._corner, 1);
        this._corner = null;
        this._savePlan(); this._drawEditor(); this._drawSide();
        break;
      }
      case "room": this._selected = this._selected === id ? null : id; this._draft = null; this._corner = null; this._drawEditor(); this._drawSide(); break;
      case "nameroom": this._draft = { naming: id }; this._selected = null; this._drawEditor(); this._drawSide(); break;
      case "delroom": plan.rooms = plan.rooms.filter((r) => r.id !== id); this._selected = null; this._draft = null; this._savePlan(); break;
      case "pick": this._placing = this._placing === id ? null : id; this._drawEditor(); this._drawSide(); break;
      case "unplace": delete plan.proxies[id]; this._savePlan(); break;
      case "autoplace": this._autoPlace(plan); break;
      case "place": {
        const p = this._proxy(id);
        this._floor = this._config.floors.some((f) => f.id === p.floor_id) ? p.floor_id : this._floor;
        this._mode = "proxies";
        go("plans");
        if (this._plan(this._floor)) { this._placing = id; this._drawEditor(); this._drawSide(); }
        break;
      }
      case "delplan":
        this._confirm("Delete this plan?", "Its picture, rooms and proxy positions are deleted. This can't be undone.", "Delete", async () => {
          await this._saving;
          this._config.plans = await this._ws("delete_plan", { floor_id: this._floor });
          this._draft = null;
          this._render();
        });
        break;
      case "forget":
        this._confirm(`Forget ${this._proxyName(id)}?`, "Do this if the proxy is gone for good. It also leaves the floor plan. If it comes back online, it appears here again.", "Forget", async () => {
          await this._ws("forget_proxy", { proxy: id });
          await this._loadConfig();
          this._poll();
        });
        break;
      case "confirm": {
        const run = this._confirmed;
        this._dialog.close();
        try { await run(); } catch (err) { this._toast(err?.message || "That didn't work.", true); }
        break;
      }

      case "pnew": this._wizard = { pin: true }; this._renderWizard(); break;
      case "pphone": w.phone = id; this._renderWizard(); break;
      case "pfloor": w.floor = id; w.spot = null; this._renderWizard(); break;
      case "pspot": {
        if (w.progress != null) break;
        const box = el.querySelector("img").getBoundingClientRect(), plan = this._plan(w.floor);
        if (!box.width) break;
        const inside = (v, most) => Math.round(Math.max(0, Math.min(most, v)));
        w.spot = [inside(((e.clientX - box.left) / box.width) * plan.width, plan.width), inside(((e.clientY - box.top) / box.height) * plan.height, plan.height)];
        this._renderWizard();
        break;
      }
      case "precord": await this._recordPin(); break;
      case "pdelete": el.disabled = true; try { await this._ws("delete_pin", { pin: id }); } catch (err) { this._toast(err?.message || "That didn't work.", true); } this._drawPins(); break;
      case "wstart": this._wizard = { step: "phone", near: {}, far: [], skipped: new Set(), checked: {} }; this._renderWizard(); break;
      case "wquit": case "wdone": this._stopMeasuring(); this._wizard = null; this._renderWizard(); break;
      case "wphone": w.phone = id; w.step = "near"; this._renderWizard(); break;
      case "wpick": w.picked = id; w.skipped.delete(id); this._renderWizard(); break;
      case "wskip": w.skipped.add(id); w.picked = null; w.error = null; this._renderWizard(); break;
      case "wstop": this._stopMeasuring(); this._renderWizard(); break;
      case "wmeasure": {
        const m = await this._measure(id);
        if (m) { w.near[id] = m; w.picked = null; }
        if (this._wizard === w && this._tab === "calibrate") this._renderWizard();
        break;
      }
      case "wstep": w.step = id; w.error = null; this._renderWizard(); break;
      case "wdrop": w.far.splice(Number(id), 1); this._renderWizard(); break;
      case "wreview":
        try {
          w.proposal = await this._ws("propose_calibration", {
            person: w.phone, one_metre: Object.fromEntries(Object.entries(w.near).map(([p, m]) => [p, m.rssi])),
            walk: w.far.map(({ proxy, distance, rssi }) => ({ proxy, distance, rssi })) });
          w.step = "review"; w.error = null;
        } catch (err) { w.error = err?.message || "Home Assistant didn't answer."; }
        this._renderWizard();
        break;
      case "wsave": {
        const { ref_power, attenuation, offsets } = w.proposal.proposed;
        w.busy = true; this._renderWizard();
        try { await this._ws("save_calibration", { ref_power, attenuation, offsets }); w.step = "check"; }
        catch (err) { this._toast(`Not saved: ${err?.message || "no answer"}`, true); }
        w.busy = false; this._renderWizard();
        break;
      }
      case "fade": el.disabled = true; await this._calculateFade(); el.disabled = false; break;
      case "fsave":
        el.disabled = true;
        try {
          await this._ws("save_attenuation", { attenuation: Number(id) });
          this._toast("Saved to Bermuda.");
          this._renderWizard();
        } catch (err) { el.disabled = false; this._toast(err?.message || "That didn't work.", true); }
        break;
      case "wundo":
        this._confirm("Go back to the previous calibration?", "Bermuda gets the values from before the last change, and restarts. Doing this again swaps them back.", "Go back", async () => {
          await this._ws("undo_calibration");
          this._toast("Bermuda has its previous calibration again.");
          this._renderWizard();
        });
        break;
      case "wcheck": this._checkRoom(id); break;

      case "dstart": this._wizard = { device: true, phone: id, near: {} }; this._renderWizard(); break;
      case "ddrop": delete w.near[id]; await this._proposeDevice(); break;
      case "dsave": {
        w.busy = true; this._renderWizard();
        const saved = await this._saveDevice(w.phone, w.proposal.proposed);
        w.busy = false;
        if (this._wizard !== w) break;
        if (saved) this._wizard = null;
        if (this._tab === "calibrate") this._renderWizard();
        break;
      }
      case "dset": el.disabled = true; await this._saveDevice(id, Number(el.dataset.value)); this._drawPhones(); break;
    }
  }

  _input(e) {
    if (e.target.dataset?.field !== "opacity") return;
    this._aligning.opacity = Number(e.target.value);
    this._main.querySelector(".stackmap").style.setProperty("--see", this._aligning.opacity / 100);
  }

  _change(e) {
    const { field, id } = e.target.dataset || {};
    if (field === "roomcolour") {
      this._paintRoom(id, e.target.value);
    } else if (field === "look") {
      const before = this._config.layout.style;
      this._config.layout.style = e.target.value;
      this._render();
      this._ws("save_style", { style: e.target.value }).catch((err) => {
        this._config.layout.style = before;
        this._toast(`The look could not be saved: ${err?.message || "no answer"}`, true);
        this._render();
      });
    } else if (field === "ranging") {
      this._ranging = e.target.checked;
      this._rangeFor = null;
      const options = this._main.querySelector(".rangeopts");
      if (options) options.hidden = !this._ranging;
      this._open.clear();
      this._drawPeople(); this._drawStage(); this._drawWho();
    } else if (field === "roomheight" || field === "proxyheight") {
      const plan = this._plan(this._floor), value = Number(e.target.value);
      if (!e.target.value || !e.target.checkValidity() && (e.target.validity.rangeUnderflow || e.target.validity.rangeOverflow)) {
        this._toast(`Type a height between ${e.target.min} and ${e.target.max} metres.`, true);
        e.target.value = field === "roomheight" ? plan.room_height ?? ROOM_HEIGHT : plan.proxies[id].z ?? PROXY_HEIGHT;
        return;
      }
      if (field === "roomheight") plan.room_height = value; else plan.proxies[id].z = value;
      this._storePlan(); // without drawing again, which would take the focus out of the next box
    }
    if (e.target.name === "area") e.target.form.querySelector(".own").hidden = !!e.target.value;
    if (e.target.dataset?.field === "picture" && e.target.files[0]) this._upload(e.target.files[0]);
  }

  async _submit(form) {
    const values = Object.fromEntries(new FormData(form)), plan = this._config.plans[this._floor], w = this._wizard;
    if (form.dataset.form === "scale") {
      const [a, b] = this._draft.points, length = Math.hypot(a[0] - b[0], a[1] - b[1]);
      if (length < 5) { this._toast("Those two points are too close together.", true); return; }
      plan.metres_per_px = Number(values.metres) / length;
      this._draft = null;
      if (this._config.layout.align[this._floor]) {
        delete this._config.layout.align[this._floor]; // the integration drops it too
        this._toast("The scale changed, so align the plans again.");
      }
      this._savePlan();
    } else if (form.dataset.form === "room") {
      const room = plan.rooms.find((r) => r.id === this._draft.naming);
      room.area_id = values.area || null;
      room.name = values.area ? this._areaName(values.area) : values.name.trim() || room.name;
      this._draft = null;
      this._savePlan();
    } else if (form.dataset.form === "far") {
      const m = await this._measure(values.proxy);
      if (m) w.far.push({ ...m, proxy: values.proxy, distance: Number(values.distance) });
      if (this._wizard === w && this._tab === "calibrate") this._renderWizard();
    } else if (form.dataset.form === "device") {
      const m = await this._measure(values.proxy);
      if (m) w.near[values.proxy] = m;
      if (this._wizard === w) await this._proposeDevice();
    } else if (form.dataset.form === "person") {
      try {
        await this._ws("save_person", { person: form.dataset.id, name: values.name, hidden: !!values.hidden });
        this._dialog.close();
        this._poll();
      } catch (err) { this._toast(err?.message || "That could not be saved.", true); }
    }
  }

  _autoPlace(plan) {
    for (const p of this._live.proxies) {
      const room = !plan.proxies[p.id] && p.area_id && plan.rooms.find((r) => r.area_id === p.area_id);
      if (!room) continue;
      const n = room.points.length;
      plan.proxies[p.id] = { x: room.points.reduce((s, q) => s + q[0], 0) / n, y: room.points.reduce((s, q) => s + q[1], 0) / n };
    }
    this._savePlan();
  }

  _personDialog(id) {
    const p = this._live.people.find((x) => x.id === id);
    if (!p) return;
    this._dialog.innerHTML = `<form data-form="person" data-id="${esc(id)}"><h2>${esc(p.bermuda_name)}</h2>
      <label>Name in Room Radar<input name="name" maxlength="60" value="${esc(p.name === p.bermuda_name ? "" : p.name)}" placeholder="${esc(p.bermuda_name)}"></label>
      <label class="tick"><input type="checkbox" name="hidden" ${p.hidden ? "checked" : ""}>Hide from the plan and the list</label>
      <div class="row"><button class="btn go">Save</button><button type="button" class="btn" data-act="close">Cancel</button></div></form>`;
    this._dialog.showModal();
  }

  _confirm(title, text, button, run) {
    this._confirmed = run;
    this._dialog.innerHTML = `<h2>${esc(title)}</h2><p>${esc(text)}</p><div class="row"><button class="btn go" data-act="confirm">${esc(button)}</button><button class="btn" data-act="close">Cancel</button></div>`;
    this._dialog.showModal();
  }

  _toast(text, bad = false) {
    const el = this.shadowRoot.getElementById("toast");
    el.textContent = text;
    el.className = bad ? "show bad" : "show";
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => { el.className = ""; }, 6000);
  }
}

const CSS_escape = (s) => window.CSS.escape(s);

const CSS = `
:host{--fg:var(--primary-text-color,#1c1c1c);--mut:var(--secondary-text-color,#6a6a6a);--card:var(--card-background-color,#fff);--bg:var(--primary-background-color,#f4f5f7);
  --line:var(--divider-color,#dcdfe3);--go:var(--primary-color,#0b7fb5);--ok:var(--success-color,#2e8b57);--bad:var(--error-color,#c62f2f);--warn:var(--warning-color,#c77700);
  display:block;height:100%;overflow:auto;background:var(--bg);color:var(--fg);font:15px/1.45 var(--ha-font-family-body,Roboto,system-ui,sans-serif);container-type:inline-size}
*{box-sizing:border-box}button,input,select{font:inherit;color:inherit}button{cursor:pointer}button:disabled{cursor:default;opacity:.5}
:focus-visible{outline:2px solid var(--go);outline-offset:2px}
.i{width:20px;height:20px;flex:none;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;vertical-align:-4px}
header{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:4px 20px;flex-wrap:wrap;padding:0 16px;background:var(--app-header-background-color,var(--card));color:var(--app-header-text-color,var(--fg));border-bottom:1px solid var(--line)}
h1{font-size:20px;font-weight:500;margin:14px 0}.menu{display:none;border:0;background:none;padding:10px;margin:0 -12px 0 -10px}:host([narrow]) .menu{display:block}
nav{display:flex;overflow-x:auto}nav button{display:flex;align-items:center;gap:8px;border:0;border-bottom:3px solid transparent;background:none;padding:14px 12px 11px;white-space:nowrap;opacity:.8}
nav button[aria-selected=true]{border-color:currentColor;opacity:1;font-weight:500}
main{padding:16px;max-width:1500px;margin:0 auto}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin:0 0 16px;min-width:0}.card.narrow{max-width:640px;margin-inline:auto}
h2{font-size:18px;font-weight:500;margin:0 0 10px}h3{font-size:14px;font-weight:500;margin:16px 0 6px;color:var(--mut)}h4{font-size:15px;font-weight:500;margin:0}p{margin:0 0 12px}
.hint{color:var(--mut);font-size:14px}.warntext{color:var(--warn)}small{color:var(--mut);font-size:13px}code{font-size:.92em}
.empty{text-align:center;padding:48px 16px;color:var(--mut)}.empty h2{color:var(--fg)}
.note{display:flex;gap:10px;align-items:flex-start;padding:10px 16px;border-bottom:1px solid var(--line);background:color-mix(in srgb,var(--c,var(--go)) 12%,var(--card))}.note .i{color:var(--c,var(--go))}.note.warn{--c:var(--warn)}.note.bad{--c:var(--bad)}
.link{border:0;background:none;padding:0;color:var(--go);text-decoration:underline;text-underline-offset:2px}
.btn{display:inline-flex;align-items:center;gap:8px;border:1px solid var(--line);background:var(--card);border-radius:8px;padding:9px 16px;cursor:pointer}.btn:hover:not(:disabled){border-color:var(--mut)}
.btn.go{background:var(--go);border-color:var(--go);color:var(--text-primary-color,#fff)}.btn.small{padding:6px 11px;font-size:14px}
.ic{border:0;background:none;padding:7px;border-radius:8px;color:var(--mut)}.ic:hover{color:var(--fg);background:color-mix(in srgb,var(--mut) 14%,transparent)}
.row{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:14px}
label{display:block;margin:0 0 12px;font-size:14px;color:var(--mut)}label input:not([type=checkbox]):not([type=file]),select{display:block;width:100%;margin-top:4px;padding:9px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font-size:16px}
label[hidden]{display:none}label.tick{display:flex;gap:10px;align-items:center;color:var(--fg);font-size:15px}label.btn{display:inline-flex;margin:0;color:var(--fg)}input[type=file]{position:absolute;width:1px;height:1px;opacity:0}
label:focus-within:has(input[type=file]){outline:2px solid var(--go);outline-offset:2px}

.setup ol{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:8px 28px}.setup li{display:flex;gap:8px;align-items:center}.setup .done .i{color:var(--ok)}.setup .done .link{color:var(--mut);text-decoration:none}
.dot{width:12px;height:12px;border:2px solid var(--mut);border-radius:50%;margin:0 4px}
.live{display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:16px;align-items:start}.live.noplans{grid-template-columns:minmax(0,640px);justify-content:center}.noplans .maps{display:none}
.maps{display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(min(100%,440px),1fr))}.maps .card,.who{margin:0}
.map{position:relative;width:100%;background:#fff;border-radius:8px;overflow:hidden;user-select:none;-webkit-user-select:none}.map.editing{touch-action:none;cursor:crosshair}
.map>img,.map>svg{position:absolute;inset:0;width:100%;height:100%;display:block}.map>img{color:#555;pointer-events:none}.over,.people,.rangemarks{position:absolute;inset:0;pointer-events:none}
.room{fill:#2f7fd6;fill-opacity:.07;stroke:#2f7fd6;stroke-opacity:.55;stroke-width:1.5;vector-effect:non-scaling-stroke}.editing .room{fill-opacity:.12;stroke-opacity:.8}.room.sel{fill-opacity:.28;stroke-width:3}
.draft{fill:#d9622b;fill-opacity:.15;stroke:#d9622b;stroke-width:2.5;vector-effect:non-scaling-stroke}polyline.draft{fill:none}
.rlabel{position:absolute;transform:translate(-50%,4px);font-size:12px;line-height:1.2;color:#23415f;background:rgba(255,255,255,.8);padding:1px 6px;border-radius:5px;white-space:nowrap}
.pmark{position:absolute;transform:translate(-50%,-50%);width:22px;height:22px;border-radius:50%;background:#fff;color:#3d5a75;border:1.5px solid currentColor;display:grid;place-items:center}.pmark .i{width:14px;height:14px}
.pmark.off{color:#c62f2f;border-style:dashed}.drag{pointer-events:auto;cursor:grab;touch-action:none}.pmark.drag{width:32px;height:32px}.pmark.drag .i{width:20px;height:20px}
.handle{position:absolute;transform:translate(-50%,-50%);width:16px;height:16px;border-radius:50%;background:#fff;border:3px solid #2f7fd6}.handle.drag::after{content:"";position:absolute;inset:-12px}.draftpt{border-color:#d9622b}.draftpt.close{width:22px;height:22px;background:#d9622b}
.person{position:absolute;transform:translate(-50%,-15px);display:flex;flex-direction:column;align-items:center;transition:left 1.6s ease,top 1.6s ease}
.person b,.whobtn i{width:30px;height:30px;border-radius:50%;display:grid;place-items:center;background:var(--c);color:#fff;font:600 12px/1 inherit;font-style:normal;flex:none}
.person b{border:2px solid #fff;box-shadow:0 1px 5px rgba(0,0,0,.45)}.person.rough b{box-shadow:0 0 0 5px color-mix(in srgb,var(--c) 28%,transparent)}
.person span{margin-top:3px;font-size:12px;line-height:1.25;color:#1c1c1c;background:rgba(255,255,255,.88);border-radius:5px;padding:0 5px;white-space:nowrap}
.person.pick{pointer-events:auto;cursor:pointer}.person.faded{opacity:.35}.whorow.ranged{background:color-mix(in srgb,var(--go) 10%,transparent);border-radius:8px}
.ranges circle{fill:none;stroke-width:2;stroke-dasharray:7 5;vector-effect:non-scaling-stroke;transition:r 1.6s ease}.ranges .other{stroke-dasharray:2 5;stroke-linecap:round}
.dist{position:absolute;transform:translate(-50%,13px);font-size:11px;font-weight:600;line-height:1.3;color:#1c1c1c;background:rgba(255,255,255,.92);border-radius:4px;padding:0 4px;white-space:nowrap}.dist.above{transform:translate(-50%,-28px)}.pmark.ghost{border-style:dotted;opacity:.75}
@media(prefers-reduced-motion:reduce){.person,.ranges circle{transition:none}}

.seg{display:inline-flex;border:1px solid var(--line);border-radius:8px;overflow:hidden}.seg button{border:0;background:var(--card);padding:6px 16px}.seg button+button{border-left:1px solid var(--line)}.seg [aria-pressed=true]{background:color-mix(in srgb,var(--go) 18%,var(--card));font-weight:500}
.stage{display:block;width:100%;height:clamp(340px,68vh,760px);background:#eef2f6;border-radius:8px;cursor:grab;touch-action:pan-y}.stage:active{cursor:grabbing}
.stagebar{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center;margin-bottom:12px}.stagebar .chips{margin:0}.zoom{display:flex;align-items:center;gap:4px;margin-left:auto}.stage+.hint{margin:10px 0 0}
.bar{display:flex;flex-wrap:wrap;align-items:center;gap:6px 18px;min-height:32px;margin-bottom:12px}
.switch{display:inline-flex;align-items:center;gap:10px;margin:0;color:var(--fg);font-size:15px;cursor:pointer}.switch input{position:absolute;opacity:0;width:1px;height:1px}
.switch i{position:relative;width:38px;height:22px;border-radius:11px;background:var(--mut);transition:background .15s}.switch i::after{content:"";position:absolute;left:3px;top:3px;width:16px;height:16px;border-radius:50%;background:#fff;transition:left .15s}
.switch input:checked+i{background:var(--go)}.switch input:checked+i::after{left:19px}.switch input:focus-visible+i{outline:2px solid var(--go);outline-offset:2px}
.cardhead{display:flex;align-items:center;gap:4px;margin-bottom:10px}.cardhead h2{margin:0}.grip{cursor:grab;touch-action:none;margin-left:-8px}.moving{outline:2px solid var(--go);opacity:.8}.moving .grip{cursor:grabbing}
.align{margin-left:auto}.gap{margin-top:18px}.num{width:68px;padding:5px 6px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--fg);text-align:right}
.stackmap{position:relative;width:100%;background:#fff;border-radius:8px;overflow:hidden;cursor:grab;touch-action:none;user-select:none;-webkit-user-select:none}.stackmap:active{cursor:grabbing}
.handle.mid{width:18px;height:18px;border-width:2px;cursor:copy;pointer-events:auto;touch-action:none}.handle.mid::before{content:"+";position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:16px;font-weight:700;line-height:1;color:#2f7fd6}.handle.mid::after{content:"";position:absolute;inset:-8px}.handle.drag{z-index:1}.handle.picked{background:#d32f2f;border-color:#fff}
.look{display:inline-flex;align-items:center;gap:8px;margin:0}.look select{width:auto}
.map.look-light{background:#fff}.map.look-dark{background:#111418}.map.look-blueprint{background:#0e2f57}
.room.tinted{fill:var(--c);fill-opacity:.3;stroke:var(--c)}.editing .room.tinted{fill-opacity:.32}.editing .room.tinted.sel{fill-opacity:.5}
.palette{margin:12px 0}.palette>span{display:block;margin-bottom:6px}.palette>div{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.swatch{width:30px;height:30px;padding:0;border-radius:50%;border:2px solid var(--line);background:var(--c,transparent);cursor:pointer}.swatch[aria-pressed=true]{outline:3px solid var(--go);outline-offset:1px}.swatch.none{background:linear-gradient(to top right,transparent 46%,#c62f2f 47% 53%,transparent 54%)}
.palette input[type=color]{width:38px;height:32px;padding:0;border:0;background:none;cursor:pointer}
.wall{stroke-linejoin:miter;stroke-miterlimit:3}
.map.look-light .wall{fill:#2b2b2b;stroke:#2b2b2b}.map.look-dark .wall{fill:#8b99a8;stroke:#8b99a8}.map.look-blueprint .wall{fill:#d6e8ff;stroke:#d6e8ff}
.map.look-light .room,.map.look-dark .room,.map.look-blueprint .room{fill-opacity:1;stroke-opacity:1;stroke-width:2;stroke-linejoin:miter}.map.look-light .room,.map.look-light .room.tinted{stroke:#2b2b2b}.map.look-dark .room,.map.look-dark .room.tinted{stroke:#8b99a8}.map.look-blueprint .room,.map.look-blueprint .room.tinted{stroke:#d6e8ff}
.map.look-light .room{fill:#f6f4ef}.map.look-light .room.tinted{fill:color-mix(in srgb,var(--c) 35%,#f6f4ef)}
.map.look-dark .room{fill:#2e343d}.map.look-dark .room.tinted{fill:color-mix(in srgb,var(--c) 45%,#2e343d)}
.map.look-blueprint .room{fill:#1c5294}.map.look-blueprint .room.tinted{fill:color-mix(in srgb,var(--c) 45%,#1c5294)}
.map.look-dark .rlabel,.map.look-blueprint .rlabel{color:#eef3f8;background:rgba(0,0,0,.35)}
.layer.map{position:absolute;border-radius:0;pointer-events:none}.layer.upper{opacity:var(--see);mix-blend-mode:multiply;background:none}.layer.upper .room{fill:#d9622b;stroke:#d9622b;stroke-opacity:1;fill-opacity:.12}label input[type=range]{padding:0;border:0;accent-color:var(--go)}

.roomrow{padding:8px 0;border-top:1px solid var(--line)}.whorow{display:flex;flex-wrap:wrap;align-items:center}.whorow.dim i{filter:grayscale(1);opacity:.6}
.whobtn{display:flex;gap:12px;align-items:center;flex:1;min-width:0;border:0;background:none;text-align:left;padding:7px 0}.whobtn b{display:block;font-weight:500}.whobtn small{display:block}.whobtn span{min-width:0}
.dists{flex-basis:100%;padding:2px 0 8px 42px;font-size:13px;color:var(--mut)}.dists div{display:grid;grid-template-columns:minmax(0,1fr) 70px 52px;gap:10px;align-items:center;padding:2px 0}.dists span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dists em{height:5px;border-radius:3px;background:color-mix(in srgb,var(--mut) 20%,transparent)}.dists s{display:block;height:100%;border-radius:3px;background:var(--go)}.dists b{text-align:right;font-weight:500;color:var(--fg)}

.proxies{display:grid;gap:12px;grid-template-columns:repeat(auto-fill,minmax(min(100%,270px),1fr));margin-bottom:12px}.proxy{border:1px solid var(--line);border-radius:10px;padding:14px}.proxy.off{border-color:var(--bad)}
.proxy h3{display:flex;gap:9px;align-items:center;margin:0;font-size:16px;color:var(--fg)}.state{width:10px;height:10px;border-radius:50%;background:var(--mut);flex:none}.state.ok{background:var(--ok)}.state.bad{background:var(--bad)}
dl{margin:12px 0 0}dl div{display:flex;justify-content:space-between;gap:12px;padding:3px 0}dt{color:var(--mut)}dd{margin:0;text-align:right}

.chips,.steps{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:14px}.chip,.steps button{border:1px solid var(--line);background:var(--card);border-radius:999px;padding:7px 16px}.steps button{display:flex;gap:8px;align-items:center;border-radius:8px}
.chip[aria-pressed=true],.steps [aria-pressed=true]{border-color:var(--go);background:color-mix(in srgb,var(--go) 14%,var(--card));font-weight:500}
.editor{display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:16px;align-items:start}.help{min-height:1.45em}
.drop{position:relative;display:block;text-align:center;padding:56px 20px;border-style:dashed;border-width:2px;cursor:pointer;color:var(--mut)}.drop h2{color:var(--fg);margin-top:10px}.drop .i{width:36px;height:36px}.drop p{max-width:460px;margin-inline:auto}
.list{list-style:none;margin:10px 0;padding:0}.list li{display:flex;align-items:center;gap:4px;border-top:1px solid var(--line);padding:2px 6px}.list li.sel{background:color-mix(in srgb,var(--go) 12%,transparent)}.list .i{color:var(--mut)}
.grow{flex:1;min-width:0;border:0;background:none;text-align:left;padding:8px 0}.foot{display:flex;flex-wrap:wrap;gap:8px;margin-top:20px;padding-top:14px;border-top:1px solid var(--line)}

.progress{display:flex;gap:6px;list-style:none;margin:0 0 20px;padding:0}.progress li{flex:1;border-top:4px solid var(--line);padding-top:6px;font-size:13px;color:var(--mut)}.progress .done{border-color:var(--ok)}.progress .now{border-color:var(--go);color:var(--fg);font-weight:500}
.phones li{gap:8px;padding-block:6px}.phones .grow{padding:2px 0}.phones small{display:block}
.calgrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 16px;align-items:start;max-width:1300px;margin-inline:auto}
.rangeopts{display:inline-flex;flex-wrap:wrap;gap:8px}.rangeopts[hidden]{display:none}.rangeopts button{padding:4px 12px}.ranges line{stroke-width:2;stroke-dasharray:7 5;vector-effect:non-scaling-stroke}
.pindot,.pinno{box-sizing:border-box;display:grid;place-items:center;width:20px;height:20px;border-radius:50%;background:var(--c);border:2px solid #fff;box-shadow:0 0 0 1px rgba(0,0,0,.45);color:#fff;font:700 11px/1 sans-serif;text-shadow:0 0 2px #000,0 0 2px #000}
.pindot{position:absolute;transform:translate(calc(-50% + var(--dx)),-50%);pointer-events:auto}.pinno{flex:none}.pinroom{margin:14px 0 4px}.pinroom small{color:var(--mut);font-weight:400}.pinroom+.list{margin:0}
.conf .unknown{fill:rgba(128,128,128,.32)}.conf .edge{fill:none;stroke:#555;stroke-width:1;vector-effect:non-scaling-stroke}.conf{margin-bottom:12px}
.legend{display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:13px}.legend i{width:90px;height:10px;border-radius:5px;background:linear-gradient(90deg,hsl(0,75%,42%),hsl(60,75%,42%),hsl(120,75%,42%))}.legend b{width:14px;height:10px;border-radius:3px;background:rgba(128,128,128,.45);margin-left:8px}
.pinmap{cursor:crosshair;margin:8px 0}.pinned{position:absolute;transform:translate(-50%,-50%);color:#d32f2f;font-size:26px;font-weight:700;pointer-events:none}
.choices{display:flex;flex-wrap:wrap;gap:10px}.measure{margin:12px 0}progress{width:100%;height:10px;accent-color:var(--go)}.now b{font-size:18px}p.now{margin:14px 0}
table{width:100%;border-collapse:collapse;margin:8px 0 14px}th,td{padding:7px 4px;border-bottom:1px solid var(--line);text-align:right;font-weight:400}th[scope=row]{text-align:left;color:var(--mut)}thead th{color:var(--mut);font-size:13px}td.new{font-weight:600}
dialog{border:1px solid var(--line);border-radius:14px;background:var(--card);color:var(--fg);padding:22px;width:min(420px,calc(100vw - 32px))}dialog::backdrop{background:rgba(0,0,0,.45)}
#toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);max-width:calc(100vw - 32px);padding:11px 18px;border-radius:8px;background:#2b2f33;color:#fff;visibility:hidden;z-index:9}#toast.show{visibility:visible}#toast.bad{background:#a32626}
@container (max-width:900px){.live,.editor,.calgrid{grid-template-columns:minmax(0,1fr)}}
@container (max-width:560px){main{padding:10px}header{padding:0 10px}h1{margin:10px 0}nav{flex-basis:100%;margin:0 -10px}nav button{flex:1;justify-content:center;padding:10px 6px 8px;font-size:13px;gap:5px}.card{padding:12px}.progress li{font-size:11px}}
`;

customElements.define("room-radar-panel", RoomRadarPanel);
})();
