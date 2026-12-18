#!/usr/bin/env node
// Local network control for the "AFD02PLUS" towel-rail controller (Avonflow, Wi-Fi app "AIwarm").
//
// The controller's Wi-Fi module is an Espressif ESP8266 running Gizwits GAgent firmware, which
// accepts commands on the home network without the (defunct) cloud service:
//   UDP 12414  discovery: send 00 00 00 03 03 00 00 03, the device replies with cmd 0x0004
//   TCP 12416  control:   get passcode (0x0006/0x0007), login (0x0008/0x0009),
//                         P0 data with sequence number (0x0093 app->device, 0x0094 reply)
// Frame: 00 00 00 03 | length (varint, counts flag+cmd+payload) | flag 00 | cmd (2 bytes) | payload
// P0 payload: 0x02 read status; 0x03 status reply / 0x04 status report (31 bytes, see datapoints.json);
//             0x01 write = action, attribute flags (4 bytes, big-endian, bit n = attr id n), writable block.
// The device only hands out its passcode briefly after power-up; once saved, it keeps working.
// Datapoint layout comes from http://api.gizwits.com/app/datapoint?product_key=5a44d7d6ae8d403babd0565995121e54
//
// Usage:
//   node heater.mjs discover                    list Gizwits devices on the network
//   node heater.mjs passcode <mac> <name>       wait for a restarted heater's passcode and save it
//   node heater.mjs status [-n name]            show the heater's current settings
//   node heater.mjs set [-n name] key=value...  change settings, e.g.
//       on=1 | on=0          mode=0 (schedule)    temp=45 (°C, 30-70)       dry=2:30 (h:mm)
//       clock=now            sched.mon=5-23       sched.all=6-8,17-22       sched.sun=off
//       or any raw datapoint name from datapoints.json, e.g. set_templ=200
import dgram from "dgram";
import net from "net";
import fs from "fs";
import path from "path";
import os from "os";
import { fileURLToPath } from "url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(DIR, "heater-config.json");
const SCHEMA = JSON.parse(fs.readFileSync(path.join(DIR, "datapoints.json"), "utf8"));
const ATTRS = SCHEMA.entities[0].attrs;
const BY_NAME = Object.fromEntries(ATTRS.map((a) => [a.name, a]));
const WRITABLE = ATTRS.filter((a) => a.type === "status_writable");
const endOf = (a) => a.position.byte_offset + (a.position.unit === "byte" ? a.position.len : 1);
const STATUS_LEN = Math.max(...ATTRS.map(endOf));
const WRITE_LEN = Math.max(...WRITABLE.map(endOf));
const FLAG_BYTES = Math.ceil(WRITABLE.length / 8);
const DAYS = ["mon", "tues", "wed", "thur", "fri", "sat", "sun"];
// Mode numbers as reported by the heater, matched to the panel icons by experiment (the schema's
// Chinese labels are 定时/常规/采暖/保温). Writing "mode" over the network always selects 0 (schedule),
// whatever value is sent; the other modes can only be chosen with the Menu key on the panel.
const MODE_GLOSS = ["schedule (clock icon)", "free (heater icon)", "timing (sun icon)", "constant 50 °C (hourglass icon)"];
// Discovery is broadcast on every IPv4 network this computer is on (e.g. 192.168.1.255 for
// 192.168.1.x/24). Set HEATER_BROADCAST to use a specific address instead.
function broadcastAddresses() {
  if (process.env.HEATER_BROADCAST) return [process.env.HEATER_BROADCAST];
  const out = new Set();
  for (const addrs of Object.values(os.networkInterfaces()))
    for (const a of addrs ?? []) {
      if (a.family !== "IPv4" || a.internal || !a.netmask) continue;
      const ip = a.address.split(".").map(Number), mask = a.netmask.split(".").map(Number);
      out.add(ip.map((b, i) => (b | (~mask[i] & 255))).join("."));
    }
  return out.size ? [...out] : ["255.255.255.255"];
}

const hex = (b) => Buffer.from(b).toString("hex").replace(/(..)/g, "$1 ").trim();

// ---------- framing ----------
function frame(cmd, payload = Buffer.alloc(0)) {
  const body = Buffer.concat([Buffer.from([0, cmd >> 8, cmd & 0xff]), payload]);
  const len = [];
  let n = body.length;
  do { let b = n & 0x7f; n >>= 7; if (n) b |= 0x80; len.push(b); } while (n);
  return Buffer.concat([Buffer.from([0, 0, 0, 3]), Buffer.from(len), body]);
}
function deframe(buf) {
  const out = [];
  while (buf.length >= 5 && buf.readUInt32BE(0) === 3) {
    let i = 4, n = 0, shift = 0, b;
    do { if (i >= buf.length) return [out, buf]; b = buf[i++]; n |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80);
    if (buf.length < i + n) return [out, buf];
    const body = buf.subarray(i, i + n);
    out.push({ cmd: body.readUInt16BE(1), payload: Buffer.from(body.subarray(3)) });
    buf = buf.subarray(i + n);
  }
  return [out, buf];
}

// ---------- discovery ----------
function parseDiscovery(p) {
  let o = 0;
  const field = () => { const l = p.readUInt16BE(o); const v = p.subarray(o + 2, o + 2 + l); o += 2 + l; return v; };
  field(); // device id (not needed for local control)
  const mac = field().toString("hex");
  field(); // firmware
  const productKey = field().toString("latin1");
  return { mac, productKey };
}
function discover(ms = 2000) {
  return new Promise((resolve) => {
    const found = new Map();
    const s = dgram.createSocket({ type: "udp4", reuseAddr: true });
    const done = () => { try { s.close(); } catch {} resolve([...found.values()]); };
    s.on("error", done);
    s.on("message", (msg, rinfo) => {
      try {
        for (const f of deframe(msg)[0]) if (f.cmd === 4) {
          const d = parseDiscovery(f.payload);
          found.set(d.mac, { ...d, ip: rinfo.address });
        }
      } catch {}
    });
    s.bind(0, () => {
      s.setBroadcast(true);
      for (const addr of broadcastAddresses()) s.send(frame(0x0003), 12414, addr, () => {}); // ignore unreachable networks
    });
    setTimeout(done, ms);
  });
}
async function locate(mac, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const d = (await discover(1500)).find((x) => x.mac === mac);
    if (d) return d.ip;
  }
  throw new Error(`heater ${mac} did not answer on the network (is it powered and connected to Wi-Fi?)`);
}

// ---------- TCP session ----------
class Session {
  constructor(ip) { this.ip = ip; this.rest = Buffer.alloc(0); this.waiters = []; this.seq = 1; }
  open() {
    return new Promise((resolve, reject) => {
      this.sock = net.connect(12416, this.ip);
      this.sock.setTimeout(15000, () => this.sock.destroy(new Error("connection timed out")));
      this.sock.once("connect", resolve);
      this.sock.on("error", (e) => { reject(e); this.waiters.splice(0).forEach((w) => w.fail(e)); });
      this.sock.on("data", (d) => {
        let frames; [frames, this.rest] = deframe(Buffer.concat([this.rest, d]));
        for (const f of frames) {
          const i = this.waiters.findIndex((w) => w.match(f));
          if (i >= 0) this.waiters.splice(i, 1)[0].ok(f);
        }
      });
    });
  }
  request(cmd, payload, match, ms = 4000) {
    return new Promise((ok, fail) => {
      const t = setTimeout(() => fail(new Error(`no reply to command 0x${cmd.toString(16)}`)), ms);
      this.waiters.push({ match, ok: (f) => { clearTimeout(t); ok(f); }, fail: (e) => { clearTimeout(t); fail(e); } });
      this.sock.write(frame(cmd, payload));
    });
  }
  async getPasscode() {
    const f = await this.request(0x0006, undefined, (f) => f.cmd === 0x0007);
    const len = f.payload.length >= 2 ? f.payload.readUInt16BE(0) : 0;
    return len ? f.payload.subarray(2, 2 + len) : null;
  }
  async login(passcode) {
    const p = Buffer.concat([Buffer.from([passcode.length >> 8, passcode.length & 0xff]), passcode]);
    const f = await this.request(0x0008, p, (f) => f.cmd === 0x0009);
    if (f.payload[0] !== 0) throw new Error("login refused: the saved passcode is not valid any more");
  }
  async p0(action, data = Buffer.alloc(0)) {
    const seq = Buffer.alloc(4); seq.writeUInt32BE(this.seq++);
    const f = await this.request(0x0093, Buffer.concat([seq, Buffer.from([action]), data]),
      (f) => f.cmd === 0x0094 && f.payload.subarray(0, 4).equals(seq));
    return f.payload.subarray(4);
  }
  async readStatus() {
    const r = await this.p0(0x02);
    if (process.env.HEATER_DEBUG) console.error("raw status:", hex(r));
    if (r[0] !== 0x03 && r[0] !== 0x04) throw new Error(`unexpected status reply ${hex(r)}`);
    const s = r.subarray(1);
    if (s.length < STATUS_LEN) throw new Error(`short status reply ${hex(r)}`);
    return s;
  }
  async write(block, flagIds) {
    const flags = Buffer.alloc(FLAG_BYTES);
    for (const id of flagIds) flags[FLAG_BYTES - 1 - (id >> 3)] |= 1 << (id & 7);
    if (process.env.HEATER_DEBUG) console.error("write:", hex(Buffer.concat([Buffer.from([1]), flags, block.subarray(0, WRITE_LEN)])));
    try { await this.p0(0x01, Buffer.concat([flags, block.subarray(0, WRITE_LEN)])); }
    catch (e) { if (!/no reply/.test(e.message)) throw e; } // some firmwares do not acknowledge writes
  }
  close() { this.sock?.destroy(); }
}

// ---------- datapoint encoding ----------
function getAttr(buf, a) {
  const p = a.position;
  return p.unit === "bit" ? (buf[p.byte_offset] >> p.bit_offset) & ((1 << p.len) - 1) : buf[p.byte_offset];
}
function setAttr(buf, a, v) {
  const p = a.position;
  const max = a.data_type === "bool" ? 1 : a.enum ? a.enum.length - 1 : a.uint_spec?.max ?? 255;
  const min = a.uint_spec?.min ?? 0;
  if (!Number.isInteger(v) || v < min || v > max) throw new Error(`${a.name}=${v} is outside ${min}-${max}`);
  if (p.unit === "bit") {
    const mask = ((1 << p.len) - 1) << p.bit_offset;
    buf[p.byte_offset] = (buf[p.byte_offset] & ~mask) | ((v << p.bit_offset) & mask);
  } else buf[p.byte_offset] = v;
}
const hoursOf = (buf, day) =>
  [0, 1, 2].flatMap((k) => [...Array(8)].map((_, b) => ((buf[BY_NAME[`${day}_data${"lmh"[k]}`].position.byte_offset] >> b) & 1 ? k * 8 + b : -1))).filter((h) => h >= 0);
function rangesText(hours) {
  if (!hours.length) return "off";
  const out = []; let start = hours[0], prev = hours[0];
  for (const h of [...hours.slice(1), 99]) {
    if (h !== prev + 1) { out.push(`${String(start).padStart(2, "0")}:00-${String(prev).padStart(2, "0")}:59`); start = h; }
    prev = h;
  }
  return out.join(", ");
}
function parseHours(spec) {
  if (spec === "off" || spec === "none") return [];
  const hours = new Set();
  for (const part of spec.split(",")) {
    const [a, b = a] = part.split("-").map(Number);
    if (!(a >= 0 && b <= 23 && a <= b)) throw new Error(`bad hour range "${part}" (use e.g. 6-8,17-22)`);
    for (let h = a; h <= b; h++) hours.add(h);
  }
  return [...hours];
}

function describe(s) {
  const v = (n) => getAttr(s, BY_NAME[n]);
  const days = ["", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const lines = [
    `power:        ${v("on_off") ? "ON" : "off"}`,
    `mode:         ${v("mode")} = ${MODE_GLOSS[v("mode")]}`,
    `target temp:  ${((v("set_temph") << 8) | v("set_templ")) / 10} °C`,
    `drying time:  ${v("dry_hour")} h ${String(v("dry_min")).padStart(2, "0")} min`,
    `clock:        ${days[v("time_week")] ?? v("time_week")} ${String(v("time_hour")).padStart(2, "0")}:${String(v("time_min")).padStart(2, "0")}`,
    `current temp: ${((v("cur_temph") << 8) | v("cur_templ")) / 10} °C`,
    `schedule:`,
    ...DAYS.map((d, i) => `  ${days[i + 1]}  ${rangesText(hoursOf(s, d))}`),
  ];
  return lines.join("\n");
}

// Apply "key=value" settings to a copy of the status block; returns [block, changed attribute ids].
function applySettings(status, args) {
  const block = Buffer.from(status.subarray(0, WRITE_LEN));
  const ids = new Set();
  const put = (name, v) => { setAttr(block, BY_NAME[name], v); ids.add(BY_NAME[name].id); };
  for (const arg of args) {
    const [key, val] = arg.split("=");
    if (val === undefined) throw new Error(`expected key=value, got "${arg}"`);
    if (key === "on") put("on_off", ["1", "on", "true"].includes(val) ? 1 : ["0", "off", "false"].includes(val) ? 0 : NaN);
    else if (key === "mode") put("mode", Number(val));
    else if (key === "temp") {
      const t = Math.round(Number(val) * 10);
      if (!(t >= 300 && t <= 700)) throw new Error("temp must be between 30 and 70 °C");
      put("set_templ", t & 0xff); put("set_temph", t >> 8);
    } else if (key === "dry") {
      const [h, m = "0"] = val.split(":");
      put("dry_hour", Number(h)); put("dry_min", Number(m));
    } else if (key === "clock") {
      const d = val === "now" ? new Date() : null;
      if (!d) throw new Error('only clock=now is supported');
      put("time_week", d.getDay() === 0 ? 7 : d.getDay()); put("time_hour", d.getHours()); put("time_min", d.getMinutes());
    } else if (key.startsWith("sched.")) {
      const day = key.slice(6);
      const days = day === "all" ? DAYS : DAYS.includes(day) ? [day] : null;
      if (!days) throw new Error(`unknown day "${day}" (use ${DAYS.join(", ")} or all)`);
      const hours = parseHours(val);
      for (const d of days) ["l", "m", "h"].forEach((k, i) =>
        put(`${d}_data${k}`, hours.filter((h) => h >= i * 8 && h < i * 8 + 8).reduce((acc, h) => acc | (1 << (h - i * 8)), 0)));
    } else if (BY_NAME[key]?.type === "status_writable") put(key, Number(val));
    else throw new Error(`unknown setting "${key}"`);
  }
  return [block, [...ids]];
}

// ---------- config ----------
const loadConfig = () => (fs.existsSync(CONFIG_PATH) ? JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) : { heaters: [] });
function pickHeater(args) {
  const i = args.indexOf("-n");
  const name = i >= 0 ? args.splice(i, 2)[1] : null;
  const { heaters } = loadConfig();
  const h = name ? heaters.find((x) => x.name === name) : heaters[0];
  if (!h) throw new Error(name ? `no heater named "${name}" in heater-config.json` : "no heaters configured yet");
  return h;
}
async function connect(h) {
  const s = new Session(await locate(h.mac));
  await s.open();
  await s.login(Buffer.from(h.passcodeHex, "hex"));
  return s;
}

// ---------- library exports (used by server.mjs) ----------
export { discover, locate, connect, loadConfig, describe, applySettings, getAttr, BY_NAME, MODE_GLOSS };

// ---------- commands ----------
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const [cmd, ...args] = isMain ? process.argv.slice(2) : ["(imported)"];
if (isMain) try {
  if (cmd === "discover") {
    const known = new Map(loadConfig().heaters.map((h) => [h.mac, h.name]));
    const list = await discover(2500);
    if (!list.length) console.log("no Gizwits devices answered");
    for (const d of list) console.log(`${d.ip}\t${d.mac}\t${d.productKey}\t${known.get(d.mac) ?? "(not configured)"}`);
  } else if (cmd === "passcode") {
    const [mac, name] = args;
    if (!mac || !name) throw new Error("usage: passcode <mac, e.g. 3ce90eaabbcc> <name>");
    console.log("Waiting for the heater's passcode: switch it off and on at the wall now (up to 10 minutes)...");
    const deadline = Date.now() + 10 * 60000;
    let code = null;
    while (!code && Date.now() < deadline) {
      const d = (await discover(1200)).find((x) => x.mac === mac);
      if (d) {
        const s = new Session(d.ip);
        try { await s.open(); code = await s.getPasscode(); } catch {} finally { s.close(); }
      }
      if (!code) await new Promise((r) => setTimeout(r, 1000));
    }
    if (!code) throw new Error("no passcode received; try restarting the heater again");
    const cfg = loadConfig();
    cfg.heaters = cfg.heaters.filter((x) => x.name !== name && x.mac !== mac).concat({ name, mac, passcodeHex: code.toString("hex") });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n");
    console.log(`Saved passcode for "${name}" to heater-config.json`);
  } else if (cmd === "status") {
    const s = await connect(pickHeater(args));
    try { console.log(describe(await s.readStatus())); } finally { s.close(); }
  } else if (cmd === "watch") {
    // Poll the status and print every datapoint that changes (current temperature only every 5 °C).
    const minutes = Number(args.find((a) => /^\d+$/.test(a)) ?? 10);
    const h = pickHeater(args.filter((a) => !/^\d+$/.test(a)));
    let s = await connect(h);
    const end = Date.now() + minutes * 60000;
    let prev = await s.readStatus();
    const stamp = () => new Date().toTimeString().slice(0, 8);
    console.log(`${stamp()} watching for ${minutes} min; initial state:\n${describe(prev)}`);
    try {
      while (Date.now() < end) {
        await new Promise((r) => setTimeout(r, 1500));
        let cur;
        try { cur = await s.readStatus(); }
        catch (e) { // the heater occasionally drops a request: reconnect and carry on
          console.log(`${stamp()} (${e.message}; reconnecting)`);
          s.close();
          try { s = await connect(h); } catch (e2) { console.log(`${stamp()} (reconnect failed: ${e2.message})`); }
          continue;
        }
        const changes = [];
        for (const a of ATTRS) {
          const was = getAttr(prev, a), now = getAttr(cur, a);
          if (was === now) continue;
          if (a.name.startsWith("cur_temp")) continue;
          changes.push(`${a.name}: ${was} -> ${now}`);
        }
        const t0 = ((prev[30] << 8) | prev[29]) / 10, t1 = ((cur[30] << 8) | cur[29]) / 10;
        const tempMoved = Math.floor(t0 / 5) !== Math.floor(t1 / 5); // report every 5 °C
        if (changes.length) console.log(`${stamp()} CHANGED ${changes.join(", ")}  [raw ${hex(cur)}]`);
        else if (tempMoved) console.log(`${stamp()} current temp ${t1} °C`);
        if (changes.length || tempMoved) prev = cur;
      }
    } finally { s.close(); }
  } else if (cmd === "set") {
    const h = pickHeater(args);
    if (!args.length) throw new Error("nothing to set (e.g. set on=1)");
    const s = await connect(h);
    try {
      const [block, ids] = applySettings(await s.readStatus(), args);
      await s.write(block, ids);
      await new Promise((r) => setTimeout(r, 1500));
      console.log(describe(await s.readStatus()));
    } finally { s.close(); }
  } else {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).map((l) => l.slice(3)).join("\n"));
  }
} catch (e) {
  console.error("Error:", e.message);
  process.exitCode = 1;
}
