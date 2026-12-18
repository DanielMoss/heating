#!/usr/bin/env node
// Home-network web controller for the towel rails: start a rail for a chosen time, or stop it.
//
// The rails are left in timing mode (sun icon, chosen once with the Menu key on each panel): in that mode
// a rail heats at 65 °C for its drying time and then switches itself off, so a rail can never be left
// on indefinitely even if this server stops. The server:
//   - never writes the "mode" datapoint (any mode write switches the rail to schedule mode, and only
//     the panel can switch it back);
//   - refuses to start a rail that is not in timing mode;
//   - as a backup, switches a rail off if it is still on 5 minutes after its time should have run out.
//
// Run: node server.mjs   (PORT=8080 by default), then open http://<this PC's address>:8080 on the phone.
import http from "http";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { connect, loadConfig, applySettings, getAttr, BY_NAME, MODE_GLOSS } from "./heater.mjs";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 8080);
const TIMING_MODE = 2;
const POLL_MS = 5000;
const BACKUP_GRACE_MS = 5 * 60000;
// Durations offered on the page. The rail stores hours (0-8) and minutes (0-60) and honours any value,
// even though its own panel only moves in 30-minute steps (a 10-minute run was tested).
const DURATIONS = [
  5, 10, 15, 20, 25, 30,               // 5-minute steps up to half an hour
  45, 60, 75, 90, 105, 120,            // 15-minute steps up to 2 hours
  150, 180, 210, 240, 270, 300, 330, 360, 390, 420, 450, 480, // 30-minute steps up to 8 hours
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);

class Rail {
  constructor(cfg) {
    this.cfg = cfg;
    this.name = cfg.name;
    this.session = null;
    this.status = null;
    this.lastSeen = 0;
    this.error = null;
    this.startedAt = null;   // when we saw/made it switch on
    this.durationMin = null; // drying time it was started with
    this.queue = Promise.resolve();
  }
  // Run one job at a time per rail: the rail's firmware drops requests if they overlap.
  run(job) {
    const p = this.queue.then(job, job);
    this.queue = p.catch(() => {});
    return p;
  }
  async withSession(fn) {
    for (let attempt = 0; ; attempt++) {
      try {
        if (!this.session) this.session = await connect(this.cfg);
        return await fn(this.session);
      } catch (e) {
        this.session?.close();
        this.session = null;
        if (attempt >= 1) throw e;
      }
    }
  }
  v(name) { return getAttr(this.status, BY_NAME[name]); }
  observe(status) {
    const wasOn = this.status ? !!this.v("on_off") : null;
    this.status = status;
    this.lastSeen = Date.now();
    this.error = null;
    const isOn = !!this.v("on_off");
    if (isOn && wasOn === false && !this.startedAt) { // switched on at the panel
      this.startedAt = Date.now();
      this.durationMin = this.v("dry_hour") * 60 + this.v("dry_min");
    }
    if (!isOn) { this.startedAt = null; this.durationMin = null; }
  }
  poll() {
    return this.run(async () => {
      try { this.observe(await this.withSession((s) => s.readStatus())); }
      catch (e) { this.error = e.message; }
    });
  }
  // Write settings, then read back and confirm; one retry if the rail ignored the write.
  set(settings, confirm) {
    return this.run(() => this.withSession(async (s) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const [block, ids] = applySettings(await s.readStatus(), settings);
        if (ids.includes(BY_NAME.mode.id)) throw new Error("refusing to write the mode datapoint");
        await s.write(block, ids);
        await sleep(1200);
        const st = await s.readStatus();
        this.status = st; this.lastSeen = Date.now(); this.error = null;
        if (confirm()) return;
      }
      throw new Error("the rail did not take the change");
    }));
  }
  async start(minutes) {
    if (!this.status) throw new Error("rail not reachable yet");
    if (this.v("mode") !== TIMING_MODE)
      throw new Error("This rail is not in timing mode. Press Menu on its panel until the sun icon shows, then try again.");
    const h = Math.floor(minutes / 60), m = minutes % 60;
    await this.set([`dry=${h}:${m}`, "on=1"], () =>
      this.v("on_off") === 1 && this.v("dry_hour") === h && this.v("dry_min") === m);
    this.startedAt = Date.now();
    this.durationMin = minutes;
    log(`${this.name}: started for ${minutes} min`);
  }
  async stop(reason = "stopped from the web page") {
    await this.set(["on=0"], () => this.v("on_off") === 0);
    this.startedAt = null; this.durationMin = null;
    log(`${this.name}: ${reason}`);
  }
  endsAt() { return this.startedAt && this.durationMin ? this.startedAt + this.durationMin * 60000 : null; }
  async backupCheck() {
    const end = this.endsAt();
    if (this.status && this.v("on_off") && end && Date.now() > end + BACKUP_GRACE_MS)
      await this.stop("backup switch-off: still on 5 minutes after its time ran out").catch((e) => log(`${this.name}: backup switch-off failed: ${e.message}`));
  }
  view() {
    const base = { name: this.name, online: Date.now() - this.lastSeen < 20000, error: this.error };
    if (!this.status) return base;
    const mode = this.v("mode");
    return {
      ...base,
      on: !!this.v("on_off"),
      mode, modeName: MODE_GLOSS[mode], timingMode: mode === TIMING_MODE,
      durationMin: this.v("dry_hour") * 60 + this.v("dry_min"),
      currentTemp: ((this.v("cur_temph") << 8) | this.v("cur_templ")) / 10,
      endsAt: this.endsAt(),
    };
  }
}

const rails = loadConfig().heaters.map((h) => new Rail(h));
if (!rails.length) { console.error("No rails in heater-config.json"); process.exit(1); }

// Poll each rail in the background.
(async function pollLoop() {
  for (;;) {
    await Promise.all(rails.map(async (r) => { await r.poll(); await r.backupCheck(); }));
    await sleep(POLL_MS);
  }
})();

// ---------- HTTP ----------
const STATIC = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/manifest.json": ["manifest.json", "application/manifest+json"],
  "/icon-192.png": ["icon-192.png", "image/png"],
  "/icon-512.png": ["icon-512.png", "image/png"],
};
// Protection against DNS rebinding, where a malicious site points its own domain name at this PC so
// that the browser treats the controller as part of that site. Requests are only answered when they
// were sent to an IP address, "localhost", this PC's name, or a name listed in ALLOWED_HOSTS
// (comma-separated, e.g. ALLOWED_HOSTS=rails.home).
const ALLOWED_NAMES = new Set(
  ["localhost", os.hostname(), `${os.hostname()}.local`, ...(process.env.ALLOWED_HOSTS ?? "").split(",")]
    .map((n) => n.trim().toLowerCase()).filter(Boolean));
function hostAllowed(hostHeader) {
  if (!hostHeader) return false;
  let name;
  try { name = new URL(`http://${hostHeader}`).hostname.toLowerCase(); } catch { return false; }
  if (net.isIP(name.replace(/^\[|\]$/g, ""))) return true; // an IP address, e.g. 192.168.1.20 or [::1]
  return ALLOWED_NAMES.has(name.replace(/\.$/, ""));
}

const json = (res, code, body) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(body)); };
function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > 10000) req.destroy(); });
    req.on("end", () => { try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  if (!hostAllowed(req.headers.host)) {
    res.writeHead(403, { "content-type": "text/plain" });
    return res.end("Open this page using the PC's IP address or name. Other names can be allowed with ALLOWED_HOSTS.");
  }
  const url = new URL(req.url, "http://x");
  try {
    if (req.method === "GET" && STATIC[url.pathname]) {
      const [file, type] = STATIC[url.pathname];
      res.writeHead(200, { "content-type": type, "cache-control": "no-cache" });
      return res.end(fs.readFileSync(path.join(DIR, "public", file)));
    }
    if (req.method === "GET" && url.pathname === "/api/rails")
      return json(res, 200, { now: Date.now(), durations: DURATIONS, rails: rails.map((r) => r.view()) });
    const m = url.pathname.match(/^\/api\/rails\/([^/]+)\/(start|stop)$/);
    if (req.method === "POST" && m) {
      // Only accept JSON requests. A web page on another site can't send these without the browser
      // first asking this server's permission (which it never gives), so other sites can't start or stop
      // the rails through a browser on the home network.
      if (!/^application\/json\b/i.test(req.headers["content-type"] ?? ""))
        return json(res, 415, { error: "Requests must be sent as JSON." });
      const rail = rails.find((r) => r.name === decodeURIComponent(m[1]));
      if (!rail) return json(res, 404, { error: "unknown rail" });
      if (m[2] === "start") {
        const { minutes } = await readBody(req);
        if (!DURATIONS.includes(minutes))
          return json(res, 400, { error: "Choose a time between 5 minutes and 8 hours." });
        await rail.start(minutes);
      } else await rail.stop();
      return json(res, 200, rail.view());
    }
    json(res, 404, { error: "not found" });
  } catch (e) {
    json(res, 409, { error: e.message });
  }
});
server.on("error", (e) => {
  if (e.code === "EADDRINUSE") { log(`port ${PORT} is already in use (is the controller already running?)`); process.exit(3); }
  throw e;
});
server.listen(PORT, () => log(`towel rail controller on port ${PORT} for: ${rails.map((r) => r.name).join(", ")}`));
