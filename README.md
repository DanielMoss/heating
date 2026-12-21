# Towel rail controller

Phone control for Avonflow electric towel rails over the home network, without the manufacturer's app or cloud.

The rails came with an app called **AIwarm**, which has since been withdrawn from Google Play and the App Store. Their Wi-Fi modules turned out to accept commands directly on the home network, so this project talks to them locally: a small server on the PC serves a web page, and the phone uses that page.

The rails are listed in `heater-config.json`, which is kept out of the repository because it holds their access codes. The examples here use two rails named `bathroom` and `ensuite`.

For the technical details of how the rails communicate, see [PROTOCOL.md](PROTOCOL.md).

## Everyday use

Open **http://*PC's address*:8080** (for example `http://192.168.1.20:8080`) on a phone connected to the home Wi-Fi, and add it to the home screen as "Towel rails" ([step 6](#6-add-the-page-to-the-phone)). To find the PC's address, run `ipconfig` on the PC and look for its IPv4 address.

Each rail has a card showing its current temperature and state:

- **Heating** turns the rail on. Choose a time with **−** and **+** (5 minutes to 8 hours), then tap **Heat for …**. The card counts down the time left.
- **Stop heating** turns it off early.
- When the time runs out, the rail switches itself off.

Messages on a card:

| Message | Meaning and fix |
|---|---|
| *This rail is in … mode, so it can't turn itself off* | The rail is not in timing mode, so the page won't start it. On the rail, press **Menu** until the **sun** icon shows. |
| *Not responding* | The PC can't reach the rail. Check it is switched on at the wall and its Wi-Fi symbol is lit steadily. See [Troubleshooting](#troubleshooting). |
| *Can't reach the controller on the PC* | The page can't reach the server. Check the PC is on and the controller is running. |

Anyone on the home Wi-Fi can use the page; there is no password.

## How it works

- Each rail is left in **timing mode** (the sun icon), chosen once with the **Menu** key on its panel. In timing mode a rail heats at about 65 °C for its set time and then **switches itself off**, so a rail can never be left on indefinitely, even if the PC is off.
- The server (`server.mjs`) checks each rail every 5 seconds. To start a rail it sets the rail's timer and switches it on; to stop it, it switches it off. It reads every change back to confirm it, and retries once if the rail missed it.
- It **never changes a rail's mode**: any mode command puts a rail into schedule mode, and only the panel can switch it back.
- It **refuses to start a rail that is not in timing mode**, because in the other modes "on" would have no time limit.
- As a **backup**, if a rail is still on 5 minutes after its time should have run out, the server switches it off.
- The server finds each rail by its hardware address every time it connects, so it doesn't matter if the router gives a rail a new IP address.

The rails' weekly schedules have been cleared, as they are not used.

## Setup from scratch

Follow these steps for a new or replacement rail, a new PC, or a rebuild.

### Requirements

- Windows PC on the home network, normally left on
- [Node.js](https://nodejs.org/) 18 or later (tested with 22.14); no extra packages are needed
- An Android phone with the **EspTouch** app, for connecting rails to Wi-Fi
- Wi-Fi on **2.4 GHz**: the rails can't use 5 GHz

### 1. Connect a rail to Wi-Fi

1. Install EspTouch from Espressif's GitHub releases: <https://github.com/EspressifApp/EsptouchForAndroid/releases> (it is not on Google Play). Allow the install from your browser when Android asks.
2. Connect the phone to the home **2.4 GHz** Wi-Fi.
3. Check the rail's Wi-Fi symbol is **blinking slowly**: that means it's waiting for Wi-Fi details. A rail that has never been connected is always in this state.
4. In EspTouch, choose **EspTouch** (not V2), enter the Wi-Fi password, and tap **Confirm**.
5. The rail's Wi-Fi symbol stops blinking and stays lit, and the rail appears in the router's device list as `ESP_xxxxxx`. **EspTouch may still say "EspTouch failed": ignore it.** The rail doesn't send the confirmation EspTouch waits for.

The broadcast reaches **any** rail nearby that is waiting for Wi-Fi details, including a neighbour's. Check the router's device list afterwards, and block any rail that isn't yours using the router's MAC filter or block list.

### 2. Get the rail's access code

Each rail needs a 10-character access code before it accepts commands. It hands the code out only briefly after it powers up.

1. Find the rail's hardware address:
   ```
   node heater.mjs discover
   ```
   New rails are listed as `(not configured)`.
2. Start the code watcher, giving the rail a name:
   ```
   node heater.mjs passcode 3ce90eaabbcc ensuite
   ```
3. Switch the rail **off and on at the wall**. Within a minute or so of it reconnecting, the watcher saves the code to `heater-config.json`, creating the file if needed. (`heater-config.example.json` shows its format.)
4. Check it works: `node heater.mjs status -n ensuite`

The code keeps working after that; you don't need to repeat this unless it stops working.

### 3. Put the rail in timing mode

On the rail, switch it on and press **Menu** (lower left) until the **sun** icon shows. It starts heating for its default time; tap the power key to switch it off, or stop it from the page. The rail remembers its mode when switched off.

### 4. Run the controller automatically

- The Startup folder (`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup`) contains **`Towel rail controller.vbs`**, a one-line launcher that starts `run-server.vbs` at log-on.
- `run-server.vbs` runs `node server.mjs` hidden and restarts it 10 seconds after it stops. If the controller is already running, it exits rather than starting a second copy. It runs under `wscript`, which has no console window, so a stray Ctrl+C can stop only the controller, which it then restarts. (An earlier batch-file version could get stuck at a hidden "Terminate batch job (Y/N)?" prompt and never restart.)
- Output goes to `server.log` in the project folder.
- To stop it starting automatically, delete the `.vbs` file. To start it now without logging off and on again, double-click it.
- The port defaults to 8080; set the `PORT` environment variable to change it.

### 5. Windows and router settings

- **Windows network profile:** the wired network is set to **Private**.
- **Windows Firewall:** *Node.js JavaScript Runtime* must be allowed on **private** networks, or the phone can't reach the page. Windows asks the first time the server runs; otherwise use *Windows Security → Firewall & network protection → Allow an app through firewall*.
- **Router:** give the PC a fixed address with a **DHCP reservation**, so the phone shortcut keeps working. It is usually under the router's LAN or DHCP settings, often called "address reservation" or "static lease". The rails don't need reservations.

### 6. Add the page to the phone

Open `http://<PC address>:8080` in Chrome, then use **⋮ → Add to home screen**.

## Command-line tool

`heater.mjs` does everything the page does and more. Run it from the project folder. Without `-n`, it uses the first rail in `heater-config.json` (bathroom).

| Command | What it does |
|---|---|
| `node heater.mjs discover` | Lists every compatible rail on the network, with IP, hardware address and name |
| `node heater.mjs status -n ensuite` | Shows a rail's settings, current temperature, clock and schedule |
| `node heater.mjs set -n ensuite on=1 dry=0:20` | Changes settings and shows the result |
| `node heater.mjs watch 10 -n bathroom` | Prints every setting that changes over the next 10 minutes, for example while pressing keys on the panel |
| `node heater.mjs passcode <mac> <name>` | Waits for a restarted rail's access code and saves it |
| `node heater.mjs` | Shows the built-in help |

Settings for `set`:

| Setting | Example | Notes |
|---|---|---|
| `on` | `on=1`, `on=0` | Switch on or off |
| `dry` | `dry=1:30` | Timing-mode duration, as hours:minutes (up to 8 hours) |
| `temp` | `temp=45` | Target temperature, 30–70 °C. Only used in free mode. |
| `clock` | `clock=now` | Sets the rail's clock from the PC |
| `sched.<day>` | `sched.mon=6-8,17-22`, `sched.all=off` | Weekly schedule by whole hours. Days: `mon tues wed thur fri sat sun all`. Only used in schedule mode. |
| `mode` | `mode=0` | **Any value selects schedule mode**; other modes can only be chosen on the panel. Avoid this. |
| raw names | `set_templ=200` | Any writable setting from `datapoints.json` |

To print the raw bytes sent and received, set `HEATER_DEBUG=1`. In PowerShell, run `$env:HEATER_DEBUG=1` before the command; in Git Bash, prefix the command, as in `HEATER_DEBUG=1 node heater.mjs status`.

## Troubleshooting

**A card says "Not responding".**
1. Check the rail is switched on at the wall and its Wi-Fi symbol is lit steadily.
2. Run `node heater.mjs discover`. If the rail is listed, the server should reconnect within a few seconds.
3. If the Wi-Fi symbol **blinks slowly**, the rail has lost its Wi-Fi details: connect it again ([step 1](#1-connect-a-rail-to-wi-fi)).

**`discover` finds no rails, but they're on the network.** The tool broadcasts on every network the PC is connected to. If it still finds nothing (for example with a VPN active), set `HEATER_BROADCAST` to your network's broadcast address, e.g. `$env:HEATER_BROADCAST="192.168.1.255"` in PowerShell.

**A start fails with "the rail did not take the change".** The rails occasionally miss a request. Try again.

**The page doesn't load.** Check that the PC is on, and that `server.log` ends with `towel rail controller on port 8080`. If it shows `port 8080 is already in use`, another program is using the port. Double-click `Towel rail controller.vbs` in the Startup folder to start the controller.

**The page says "Open this page using the PC's IP address or name".** To stop other websites from reaching it through your browser, the controller only answers when it's opened by IP address, `localhost` or the PC's own name. To use another name, such as one set up in the router, set `ALLOWED_HOSTS` before starting the controller, e.g. `ALLOWED_HOSTS=rails.home` (several names can be separated by commas).

**"login refused: the saved passcode is not valid any more".** Get a new access code with the `passcode` command ([step 2](#2-get-the-rails-access-code)). The new code replaces the old one in `heater-config.json`.

**After a power cut.** The rails come back switched off. Their clocks reset to Monday 12:00, which doesn't matter in timing mode. If a card then says the rail isn't in timing mode, press **Menu** until the sun shows.

**After changing the Wi-Fi password.** Each rail needs connecting again with EspTouch ([step 1](#1-connect-a-rail-to-wi-fi)), which only works while its Wi-Fi symbol is blinking slowly. It isn't yet known how to put an already-connected rail back into that state: the manual's method (holding the power key) does nothing on these rails. A rail that can't reach its old network may start blinking slowly by itself, and a factory reset may also do it, but neither has been tested. Their access codes will probably still work afterwards; if not, get new ones ([step 2](#2-get-the-rails-access-code)).

**Factory reset.** With the rail on, hold the power key for 10 seconds; the whole screen lights up and the rail switches off. This restores the default settings (2-hour timer, 05:00–23:59 schedule, clock Monday 12:00). Put it back into timing mode afterwards.

**Moving to a new PC.** Install Node.js, copy the project folder, and repeat [steps 4–6](#4-run-the-controller-automatically): the Startup launcher (fix the path inside the `.vbs` file if the folder moved), the firewall permission, the router reservation, and the phone shortcut.

## Files

| File | Purpose |
|---|---|
| `server.mjs` | The controller: web page server and safety checks |
| `public/` | The phone page (`index.html`), app manifest and icons |
| `heater.mjs` | Command-line tool, also used by the server for all communication with the rails |
| `heater-config.json` | Each rail's name, hardware address and **access code**. Keep it private: anyone with it, on the home network, can control the rails. It is listed in `.gitignore`, so git leaves it out. |
| `heater-config.example.json` | The format of `heater-config.json`, with placeholder values |
| `.gitignore` | Keeps the access codes, the log and IDE files out of the repository |
| `datapoints.json` | The rails' list of settings, downloaded from the Gizwits platform |
| `run-server.vbs` | Keeps the controller running; started by the Startup launcher |
| `make-icons.mjs` | Draws the home-screen icons (`node make-icons.mjs`) |
| `server.log` | The controller's log: one line per start, stop or restart. It is never trimmed, but grows only about 100 bytes per entry; to clear it, delete it while the controller isn't running (Windows keeps it locked otherwise) and a new one is started. |
| `PROTOCOL.md` | Technical notes on how the rails communicate |
