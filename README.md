# DVSwitch Changer

Web panel on **port 8080** for changing what an ASL3 node is linked to — AllStar,
EchoLink, and digital voice via DVSwitch (DMR, YSF, NXDN, P25, D-STAR, M17).
A CLI ships alongside it.

**Zero dependencies.** Plain Node, no build step, no `npm install`, no web fonts —
it works on a node with no route to the internet.

## Install

```bash
scp -r dvswitch-changer/ pi@allnode.local:/tmp/
ssh pi@allnode.local
sudo /tmp/dvswitch-changer/install.sh
```

That copies to `/opt/dvswitch-changer`, writes `config.json`, installs and starts
the systemd unit, links the `dvswitch-changer` CLI, and prints the URL. Then open
`http://<node-ip>:8080/`.

To run it by hand instead:

```bash
cd /opt/dvswitch-changer && sudo node server.js
```

Check it before it touches the radio — `"dryRun": true` in `config.json` makes
every command print without executing:

```bash
sudo node server.js          # banner shows DRY RUN and the detected node
```

## Node detection

Read from `/etc/asterisk/rpt.conf`. Every purely numeric stanza is collected in
file order, `#include` directives (globs included) are followed, and:

* the **last** stanza `>= 2000` becomes the AllStar node
* the **last** stanza below it becomes the DVSwitch bridge node

So the usual `[1995]` + `[57686]` pair resolves to node `57686`, bridge `1995`
with no configuration. `[general]`, `[nodes]` and `[57686-telemetry]` are ignored.
Multiple nodes ≥ 2000 logs a warning and uses the bottom-most. Override with
`"node"` / `"bridgeNode"` in `config.json`.

If nothing is detectable the panel says so in a banner and refuses every POST
with a 503 rather than firing commands at a guessed node number.

## Commands issued

| Action | Command |
|---|---|
| Drop all links | `asterisk -rx "rpt fun <NODE> ilink6"` |
| AllStar connect | `asterisk -rx "rpt fun <NODE> *3<TARGET>"` |
| AllStar disconnect | `asterisk -rx "rpt fun <NODE> *1<TARGET>"` |
| EchoLink connect | `asterisk -rx "rpt fun <NODE> *33<TARGET>"` |
| EchoLink disconnect | `asterisk -rx "rpt fun <NODE> *13<TARGET>"` |
| Digital connect | `*3<BRIDGE>` → `DVSwitch.sh <MODE>` → `DVSwitch.sh <TG>` |
| Digital disconnect | `ilink6` → `DVSwitch.sh disconnect` |

The **Drop existing links first** checkbox sends `ilink6` plus a DVSwitch
disconnect ahead of any connect, so you land on one link instead of stacking
them. It's on by default and the setting persists.

Everything the panel does is echoed in the **Commands sent** window, so what ran
is never a mystery.

## The panel

* **Link type** row — AllStar and EchoLink sit alongside the digital modes, since
  from the operator's side they're all just "what am I linking to". Picking one
  relabels the target field (talkgroup vs reflector vs node number) and switches
  the phone keyboard between numeric and text for D-STAR/M17.
* **Memory channels** — store the current link under a name. Click to recall and
  connect. Number keys **1–9** recall channels from the keyboard. Stored in
  `/var/lib/allnode/dvswitch-favorites.json`, seeded from `favorites` in
  `config.json`, never rewriting your config.
* **Disconnect everything** — `ilink6` plus DVSwitch disconnect, with a confirm.
* Status re-polls every 5s and pauses on a hidden tab.

## API

Every panel action is a plain JSON endpoint, so the unified dashboard or a
hardware button can drive it.

```
GET  /api/status              node, bridge, current link, live `rpt nodes`, modes, favorites
GET  /api/log?since=N         command log ring buffer
POST /api/connect             {"type":"allstar","target":"40894"}
                              {"type":"echolink","target":"550050"}
                              {"type":"digital","mode":"DMR","target":"3100"}
POST /api/disconnect          {} drops the remembered link, or pass an explicit target
POST /api/disconnect-all      ilink6 + DVSwitch disconnect
POST /api/settings            {"disconnectFirst":true}
GET  /api/favorites
POST /api/favorites           {"name":"TAC 310","type":"digital","mode":"DMR","target":"3100"}
                              {"delete":0}
```

Connect and disconnect return `{ok, result, log[], status}` — the `log` array is
the exact commands that ran.

```bash
curl -X POST localhost:8080/api/connect \
  -H 'Content-Type: application/json' \
  -d '{"type":"digital","mode":"YSF","target":"21493"}'
```

## Security

**The panel keys your transmitter, and it ships open.** Anyone who can reach port
8080 can change your links. On a trusted home LAN that's usually fine. Otherwise:

```json
"web": { "auth": { "user": "k0nnk", "pass": "choose-something" } }
```

That turns on HTTP Basic with a constant-time credential compare. It is *not*
encrypted — put it behind your existing HTTPS reverse proxy if the node is
exposed, or bind it to localhost with `"host": "127.0.0.1"` and reach it over an
SSH tunnel or Tailscale.

Never port-forward this to the internet as-is.

Built in regardless of auth:

* Commands run through `execFile` with an argument array — **never a shell** — and
  node numbers (`^\d{1,7}$`) and talkgroups (`^[A-Za-z0-9]{1,16}$`, so `REF001C`
  and `XLX307A` pass) are validated before use. A talkgroup field can't become a
  shell metacharacter.
* One command sequence at a time. Without that lock, two phones pressing Connect
  together could interleave an `ilink6` into the middle of the other's sequence.
* Cross-origin POSTs refused; static serving is guarded against path traversal.

## CLI

```bash
dvswitch-changer                        # interactive menu
dvswitch-changer status
dvswitch-changer allstar  connect 40894
dvswitch-changer echolink connect 550050
dvswitch-changer dv connect DMR 3100
dvswitch-changer dv connect DSTAR REF001C
dvswitch-changer disconnect-all --dry-run
```

Flags: `--node= --bridge= --config= --dry-run --json --disconnect-first
--no-disconnect-first`.

## Library

```js
const { LinkManager } = require('/opt/dvswitch-changer');
const lm = new LinkManager({ onLog: console.log });
lm.init();
await lm.connectDigital('DMR', '3100');
await lm.disconnectAll();
console.log(await lm.status());
```

## Config

Looked up in order: `$DVSWITCH_CHANGER_CONFIG`, `/opt/dvswitch-changer/config.json`,
`/etc/allnode/dvswitch-changer.json`, `/etc/dvswitch-changer.json`.

Two knobs worth calling out:

* **`dvswitchArgStyle`** — `"bare"` (default) issues `DVSwitch.sh DMR` then
  `DVSwitch.sh 3100`. Set `"subcommand"` for builds wanting `DVSwitch.sh mode DMR`
  and `DVSwitch.sh tune 3100`.
* **`delays.afterMode`** — MMDVM_Bridge restarts on a mode change and will swallow
  a tune that lands too early. Raise it if the first tune after switching modes
  gets ignored.

## Service

```bash
sudo systemctl status dvswitch-changer
sudo systemctl restart dvswitch-changer
sudo journalctl -u dvswitch-changer -f
```

The unit runs as root because `asterisk -rx` requires it. It uses `/bin/node`
directly rather than `env node`, matching a pinned runtime.

## Files

```
server.js                 web server + JSON API (port 8080)
public/                   the panel — index.html, panel.css, app.js
index.js                  LinkManager: all connect/disconnect logic
lib/rptconf.js            rpt.conf parser and node detection
lib/exec.js               execFile wrapper, no shell
lib/state.js              atomic JSON state file
bin/dvswitch-changer.js   CLI
install.sh                installer
dvswitch-changer.service  systemd unit
```
