# Towel rail protocol notes

These notes record how the towel rails communicate and behave, as worked out by testing in December 2026. They are what the code in this project is based on. Some of it comes from public reverse-engineering of the same platform, and that is marked as such. Everything else was observed directly on these rails.

## The hardware

| | |
|---|---|
| Rails | Avonflow (Jiangxi Avonflow HVAC Tech Co.) electric towel rails with an "LCD controller" |
| Original app | **AIwarm**: Android `com.avonflow.avonflow`, iOS App Store id `1411725118`. Withdrawn from both stores; no archived listings found. |
| Wi-Fi module | **Espressif ESP8266**. MAC prefix `3C:E9:0E` (Espressif Inc.); DHCP hostname `ESP_` + last 3 bytes of the MAC, e.g. `ESP_AABBCC` for `3c:e9:0e:aa:bb:cc` |
| Firmware | **Gizwits GAgent** for SoC (the device logic runs on the ESP8266 itself). Discovery reports firmware `04020037`, version `4.1.2`, and cloud server `api.gizwits.com:80`. |
| Gizwits product | Name **AFD02PLUS**, product key `5a44d7d6ae8d403babd0565995121e54`, packet version `0x00000004`, "standard" protocol |

The panel has four touch keys in the corners of its square face, which are invisible until touched. **Power** is upper left, **Menu** lower left (shown as "M" in the manual's diagrams), **+** upper right, and **−** lower right.

### What doesn't work

- **Tuya / Smart Life.** These are not Tuya devices; Smart Life never finds them. A "SmartLife-…" network seen during testing belonged to another device.
- **The original app.** It has been withdrawn, and Gizwits' cloud registration for this product is not needed for local control.

### Cloud contact

With a rail paired via EspTouch, it made **no DNS lookups at all** after restarts. This was checked by temporarily pointing the network's DNS at a logging resolver. It accepts no connections except on the ports below.

## Connecting a rail to Wi-Fi

An unconfigured rail waits for Wi-Fi details with its Wi-Fi symbol **blinking slowly**. The manual says holding the power key for 5 seconds while the rail is off enters this state for 60 seconds, but on these rails it does nothing. It does **not** create a hotspot. It listens for Espressif's **ESP-TOUCH (SmartConfig) v1** broadcast:

- Espressif's **EspTouch** Android app (v2.4.0, from GitHub) sends it. After about 40 seconds the app reports "EspTouch failed", but the rail has joined the network: its Wi-Fi symbol goes **steady** and it appears in the router's device list. The rail just doesn't send the confirmation the app waits for.
- Any unconfigured rail in range picks up the broadcast; a neighbour's rail joined the network this way.
- The rail gets its address by DHCP, and its address can change after a restart, so the tools locate rails by MAC address using discovery.

## Network protocol

All of this happens on the home network. The format matches the community documentation of Gizwits' LAN protocol: [node-ph803w PROTOCOL.md](https://github.com/Apollon77/node-ph803w/blob/main/PROTOCOL.md) and the port constants in [Gizwits-GAgent `gagent.h`](https://github.com/gizwits/Gizwits-GAgent/blob/master/gagent/include/gagent.h).

| Port | Use |
|---|---|
| UDP **12414** | Discovery: the rail answers requests here |
| TCP **12416** | Control: the only open TCP port (a full 1–65535 scan found nothing else). Closed ports don't refuse connections; they ignore them. |
| UDP 2415 | Device broadcasts, per the Gizwits source. None seen from these rails. |

### Framing

Every message, UDP or TCP, has this format:

```
00 00 00 03 | length | 00 | command (2 bytes) | payload
```

- `00 00 00 03` is a fixed prefix.
- **length** counts the bytes after itself (flag + command + payload). It is variable-length: 7 bits per byte, with the high bit meaning "more bytes follow". Every message seen so far fits in one byte.
- The flag byte is always `00`.
- The command is big-endian.

### Discovery (UDP)

Send `00 00 00 03 03 00 00 03` to UDP 12414, either to the rail's address or to the network's broadcast address (for example `192.168.1.255` on a `192.168.1.x` network). The rail replies from port 12414 with command `0x0004`. Its payload is a sequence of fields, each prefixed with a 2-byte big-endian length:

| Field | Example (bathroom) |
|---|---|
| Device ID (22 characters) | *(unique per rail; used by the cloud, not needed locally)* |
| MAC (6 bytes) | `3c e9 0e aa bb cc` (last three bytes replaced here) |
| Firmware | `04020037` |
| Product key (32 ASCII hex characters) | `5a44d7d6ae8d403babd0565995121e54` |

These are followed by 8 bytes of "MCU attributes" (all zero) and NUL-terminated strings: `api.gizwits.com:80`, `4.1.2`, `00000001`.

### Session (TCP 12416)

| Step | Send | Reply |
|---|---|---|
| Get the access code | `00 00 00 03 03 00 00 06` | `0x0007`: 2-byte length + code. Empty (`… 00 07 00 00`) except just after power-up. |
| Log in | `00 00 00 03 0f 00 00 08` + `00 0a` + the 10-byte code | `00 00 00 03 04 00 00 09 00` (`00` = success, `01` = refused) |
| Read status | `0x0093` + 4-byte sequence number + `02` | `0x0094` + the same sequence number + status |
| Write settings | `0x0093` + 4-byte sequence number + `01` + flags + values | Not relied on; the tools read the status back |

`0x0090` + `02` also reads the status; the reply comes back as `0x0091`, without a sequence number. The tools use `0x0093`/`0x0094` because the sequence number makes it easy to match replies to requests.

**About the access code ("passcode"):**
- The rail hands it out only for a short time **after powering up**. A restart at the wall is the reliable way to get it: it arrived within seconds of the rail reconnecting.
- Asking at other times gets an empty reply.
- Once saved, it keeps working across sessions and restarts.
- It's 10 printable characters.

**Reliability:** a rail occasionally ignores a request (no reply within 4 seconds), roughly every few minutes when polled every 1.5 seconds, and more often with two clients polling. Closing the connection and logging in again always recovers. The Gizwits source allows up to 8 LAN clients.

### Status and settings

A status reply is `03` followed by 31 bytes. Writes use the first 29 bytes; the last two (current temperature) are read-only. The layout comes from Gizwits' published list of settings for this product (`datapoints.json`, downloaded from `http://api.gizwits.com/app/datapoint?product_key=5a44d7d6ae8d403babd0565995121e54`; the `euapi` and `usapi` hosts return "Datapoints not defined").

| Byte | Setting | Meaning |
|---|---|---|
| 0, bit 0 | `on_off` | 1 = on |
| 0, bits 1–2 | `mode` | 0 schedule, 1 free, 2 timing, 3 constant (see [Modes](#modes)) |
| 1–2 | `set_templ`, `set_temph` | Target temperature, **little-endian, in 0.1 °C** (`f4 01` = 500 = 50.0 °C). Only used in free mode. |
| 3 | `dry_min` | Timing-mode duration, minutes part (0–60) |
| 4 | `dry_hour` | Timing-mode duration, hours part (0–8) |
| 5–25 | `mon_datal` … `sun_datah` | Weekly schedule: 3 bytes per day, Monday first. Byte *l* covers hours 0–7, *m* 8–15, *h* 16–23; bit *n* of each byte is the hour *n* after that byte's start. `e0 ff ff` = 05:00–23:59. |
| 26 | `time_week` | Day of the week, 1 = Monday … 7 = Sunday |
| 27 | `time_hour` | Clock hour |
| 28 | `time_min` | Clock minute |
| 29–30 | `cur_templ`, `cur_temph` | Current temperature, little-endian, in 0.1 °C (read-only) |

Example status read just after a factory reset and restart:

```
03 00 f4 01 00 02 e0 ff ff e0 ff ff e0 ff ff e0 ff ff e0 ff ff e0 ff ff e0 ff ff 01 0c 00 d8 00
```

That decodes as off, mode 0, target 50.0 °C, drying time 2 h 00, schedule 05:00–23:59 every day, clock Monday 12:00, and current temperature 21.6 °C.

### Writing settings

```
01 | flags (4 bytes, big-endian) | values (29 bytes: status bytes 0-28)
```

- Bit *n* of the flags marks setting *n* (the `id` in `datapoints.json`: `on_off` = 0, `mode` = 1, `set_templ` = 2, … `time_min` = 29) as changed.
- The rail applies only the flagged settings. The tools send the current values for everything else.
- Examples:
  - Switch on: `01 00 00 00 01 01 f4 01 …`
  - Set Tuesday's schedule only (ids 9–11): flags `00 00 0e 00`
  - Set the temperature to 45.0 °C (ids 2–3): flags `00 00 00 0c`, values starting `… c2 01 …`

Changes made on the panel show up in the status within about a second.

## Behaviour

### Modes

The **Menu** key cycles **free → timing → constant → schedule → free**. The mode numbers were matched to the panel icons by pressing Menu and reading the status after each press:

| Value | Icon | Manual's name | Label in Gizwits' list | Behaviour |
|---|---|---|---|---|
| 0 | Clock | Schedule | 定时 | Heats during the hours marked in the weekly schedule |
| 1 | Heater | Free | 常规 | Heats to the target temperature (30–70 °C) with no time limit |
| 2 | Sun | Timing | 采暖 | Heats at a fixed temperature for the drying time, then switches off |
| 3 | Hourglass | Constant | 保温 | Holds 50 °C with no time limit |

The rail **remembers its mode when switched off**, and switching it on over the network resumes that mode.

**Writing `mode` always selects schedule mode (0), whatever value is sent.** Tested:
- values 1, 2 and 3 starting from mode 0;
- values 1 and 2 starting from modes 2 and 1;
- mode together with `on_off` in one write;
- every setting flagged at once;
- the mode value placed at each other bit position in byte 0.

Writing the temperature or drying time doesn't change the mode either. So **free, timing and constant mode can only be chosen with the Menu key**. How the original app selected modes is unknown.

### Timing mode (used by this project)

- **Start:** switching the rail on over the network starts the countdown.
- **Duration:** any value works, not just the panel's 30-minute steps.
  - A 10-minute run switched off 10 minutes 3 seconds after starting.
  - A 5-minute run started from the web page.
  - The display shows the new time straight away, e.g. `0:10`.
- **Changing the duration while it's running** updates the display and appears to **restart** the countdown from the new value: a rail changed from 2:00 to 0:30 about a minute into its run switched off about 30 minutes after the change.
- **No countdown is reported:** `dry_hour` and `dry_min` stay at the set duration while it runs, so the server keeps its own timer to show the time left.
- **When the time runs out**, `on_off` becomes 0 and the mode stays at 2, ready for the next start.
- **Temperature:** the manual says it is fixed at 65 °C. A rail reached 61 °C after 30 minutes and was still rising.

### Free mode

The target temperature is honoured: with 45 °C set over the network, the rail heated to and held 44.7–45.2 °C. The panel's display updates immediately when the target changes over the network.

### Schedule mode

- The schedule only runs while the rail is **on**: a rail that is off doesn't heat during scheduled hours.
- It **ignores the target temperature**. With the target set to 40 °C, the rail heated past 48 °C and was still slowly rising when the test ended. The fixed temperature it uses (probably 50 °C) wasn't confirmed.
- Removing the current hour from the schedule stops the heating straight away.
- Both rails' schedules have been cleared, as this project doesn't use them.

### Clock

- The clock is not kept through a power cut: it resets to **Monday 12:00**.
- It can be set over the network (`time_week`, `time_hour`, `time_min`), and keeps time correctly afterwards.

### Other observations

- **One-off schedule change:** the first time the bathroom rail was switched on over the network after a restart, its Tuesday schedule byte `tues_datal` changed from `e0` to `02` without being written. An identical command later didn't repeat it, so it is probably a glitch in the rail, but it is worth knowing about.
- **Temperature response:** heat reaches the rail's sensor about a minute after the element switches on. The rail then warms by roughly 5 °C every 20 seconds, and keeps warming briefly after switching off.

## Open questions

- How to put an already-connected rail back into Wi-Fi pairing mode (needed after a Wi-Fi password change), since the manual's power-key hold does nothing.
- How the original app switched modes, if it could.
- Whether **timing mode** and a **cleared schedule** survive a power cut. The clock doesn't.
- The fixed temperatures used in schedule and timing modes.
- Whether the access code changes after a factory reset or re-pairing.
