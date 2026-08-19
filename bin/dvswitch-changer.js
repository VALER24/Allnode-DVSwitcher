#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('node:readline/promises');
const { stdin, stdout } = require('node:process');

const { LinkManager } = require('..');

const CONFIG_PATHS = [
  process.env.DVSWITCH_CHANGER_CONFIG,
  path.join(__dirname, '..', 'config.json'),
  '/etc/allnode/dvswitch-changer.json',
  '/etc/dvswitch-changer.json',
].filter(Boolean);

const C = process.stdout.isTTY
  ? {
      b: (s) => `\x1b[1m${s}\x1b[0m`,
      dim: (s) => `\x1b[2m${s}\x1b[0m`,
      g: (s) => `\x1b[32m${s}\x1b[0m`,
      y: (s) => `\x1b[33m${s}\x1b[0m`,
      r: (s) => `\x1b[31m${s}\x1b[0m`,
      c: (s) => `\x1b[36m${s}\x1b[0m`,
    }
  : new Proxy({}, { get: () => (s) => s });

// ------------------------------------------------------------------ arg parse

function parseArgs(argv) {
  const flags = {};
  const args = [];
  for (const a of argv) {
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      flags[k] = v === undefined ? true : v;
    } else if (a === '-h') {
      flags.help = true;
    } else {
      args.push(a);
    }
  }
  return { flags, args };
}

function loadConfig(explicit) {
  const paths = explicit ? [explicit] : CONFIG_PATHS;
  for (const p of paths) {
    try {
      const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
      cfg.__source = p;
      return cfg;
    } catch (err) {
      if (explicit) throw new Error(`Cannot load config ${p}: ${err.message}`);
    }
  }
  return {};
}

// --------------------------------------------------------------------- output

let JSON_MODE = false;
const logLines = [];
const log = (m) => {
  logLines.push(m);
  if (!JSON_MODE) console.log(C.dim(m));
};
const say = (m) => {
  if (!JSON_MODE) console.log(m);
};
const emit = (obj) => {
  if (JSON_MODE) console.log(JSON.stringify({ ok: true, log: logLines, ...obj }, null, 2));
};
const fail = (err, code = 1) => {
  if (JSON_MODE) console.log(JSON.stringify({ ok: false, error: err.message, log: logLines }, null, 2));
  else console.error(C.r(`error: ${err.message}`));
  process.exit(code);
};

function usage() {
  console.log(`
${C.b('dvswitch-changer')} — AllStar / EchoLink / DVSwitch link changer

${C.b('USAGE')}
  dvswitch-changer                              interactive menu
  dvswitch-changer status
  dvswitch-changer node
  dvswitch-changer allstar  connect|disconnect <node>
  dvswitch-changer echolink connect|disconnect <node>
  dvswitch-changer dv       connect <MODE> <TG|REFLECTOR>
  dvswitch-changer dv       disconnect
  dvswitch-changer disconnect                   drop the remembered link
  dvswitch-changer disconnect-all               ilink6 + DVSwitch disconnect
  dvswitch-changer favorites [name]             list, or connect a favorite

${C.b('OPTIONS')}
  --node=N              override the node from rpt.conf
  --bridge=N            override the DVSwitch bridge node (default: auto / 1995)
  --config=PATH         config file to use
  --dry-run             print the commands, run nothing
  --json                machine-readable output
  --disconnect-first    force ilink6 before connecting
  --no-disconnect-first skip ilink6 before connecting
  -h, --help

${C.b('EXAMPLES')}
  dvswitch-changer allstar connect 40894
  dvswitch-changer echolink connect 550050
  dvswitch-changer dv connect DMR 3100
  dvswitch-changer dv connect YSF 21493
  dvswitch-changer dv connect DSTAR REF001C
  dvswitch-changer disconnect-all --dry-run
`);
}

// ----------------------------------------------------------------------- main

async function main() {
  const { flags, args } = parseArgs(process.argv.slice(2));
  if (flags.help) return usage();
  JSON_MODE = !!flags.json;

  const fileCfg = loadConfig(flags.config);
  const cfg = { ...fileCfg, onLog: log };
  if (flags.node) cfg.node = Number(flags.node);
  if (flags.bridge) cfg.bridgeNode = Number(flags.bridge);
  if (flags['dry-run']) cfg.dryRun = true;
  if (flags['disconnect-first']) cfg.disconnectFirst = true;
  if (flags['no-disconnect-first'] || flags['disconnect-first'] === 'false') cfg.disconnectFirst = false;

  const lm = new LinkManager(cfg);
  const favorites = Array.isArray(fileCfg.favorites) ? fileCfg.favorites : [];

  try {
    lm.init();
  } catch (err) {
    fail(err);
  }

  const [cmd, ...rest] = args;

  try {
    switch ((cmd || '').toLowerCase()) {
      case undefined:
      case '':
        return await interactive(lm, favorites);

      case 'node':
        say(`${C.b('node')}   ${lm.node}`);
        say(`${C.b('bridge')} ${lm.bridgeNode}`);
        return emit({ node: lm.node, bridgeNode: lm.bridgeNode, all: lm.detected && lm.detected.all });

      case 'status': {
        const s = await lm.status();
        if (!JSON_MODE) printStatus(s);
        return emit({ status: s });
      }

      case 'allstar':
      case 'as':
        return emit({
          result:
            rest[0] === 'disconnect'
              ? await lm.disconnectAllstar(rest[1])
              : await lm.connectAllstar(requireArg(rest[1], 'node number')),
        });

      case 'echolink':
      case 'el':
        return emit({
          result:
            rest[0] === 'disconnect'
              ? await lm.disconnectEcholink(rest[1])
              : await lm.connectEcholink(requireArg(rest[1], 'node number')),
        });

      case 'dv':
      case 'dvswitch':
      case 'digital':
        if (rest[0] === 'disconnect') return emit({ result: await lm.disconnectDigital() });
        return emit({
          result: await lm.connectDigital(
            requireArg(rest[rest[0] === 'connect' ? 1 : 0], 'mode'),
            requireArg(rest[rest[0] === 'connect' ? 2 : 1], 'talkgroup/reflector')
          ),
        });

      case 'disconnect':
        return emit({ result: await lm.disconnect() });

      case 'disconnect-all':
      case 'ilink6':
        return emit({ result: await lm.disconnectAll() });

      case 'favorites':
      case 'fav': {
        if (!rest[0]) {
          if (!favorites.length) say(C.y('No favorites configured (add a "favorites" array to config.json).'));
          favorites.forEach((f, i) => say(`  ${String(i + 1).padStart(2)}. ${C.b(f.name)}  ${describe(f)}`));
          return emit({ favorites });
        }
        const key = rest[0].toLowerCase();
        const f =
          favorites[Number(key) - 1] ||
          favorites.find((x) => String(x.name).toLowerCase() === key);
        if (!f) throw new Error(`No favorite named "${rest[0]}"`);
        return emit({ result: await lm.connect(f) });
      }

      default:
        usage();
        process.exit(2);
    }
  } catch (err) {
    fail(err);
  }
}

function requireArg(v, what) {
  if (v === undefined || v === '') throw new Error(`Missing ${what}`);
  return v;
}

function describe(f) {
  const t = String(f.type).toLowerCase();
  if (t === 'digital' || t === 'dv' || t === 'dvswitch') return C.dim(`${f.mode} ${f.target}`);
  return C.dim(`${t} ${f.target ?? f.node}`);
}

function printStatus(s) {
  say('');
  say(`  ${C.b('Node')}            ${s.node}   ${C.dim(`(bridge ${s.bridgeNode})`)}`);
  say(`  ${C.b('rpt.conf')}        ${s.rptConf}${s.detected ? C.dim(`  stanzas: ${s.detected.join(', ')}`) : ''}`);
  say(`  ${C.b('Disc. first')}     ${s.disconnectFirst ? C.g('on') : C.y('off')}`);
  say(
    `  ${C.b('Last link')}       ${
      s.current ? C.c(describe(s.current)) + C.dim(`  ${s.current.at || ''}`) : C.dim('none')
    }`
  );
  if (s.links) {
    say('');
    say(C.b('  rpt nodes'));
    for (const l of s.links.split('\n')) say('    ' + l);
  }
  if (s.error) say(`  ${C.y('!')} ${s.error}`);
  say('');
}

// ----------------------------------------------------------------- interactive

async function interactive(lm, favorites) {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  const ask = async (q) => (await rl.question(q)).trim();

  const bail = () => {
    rl.close();
    console.log('');
    process.exit(0);
  };
  rl.on('SIGINT', bail);

  try {
    for (;;) {
      const cur = lm.state.current;
      console.log('');
      console.log(C.b('  DVSwitch Changer') + C.dim(`   node ${lm.node} / bridge ${lm.bridgeNode}`));
      console.log(
        C.dim('  current: ') + (cur ? C.c(describe(cur)) : C.dim('nothing linked (per saved state)'))
      );
      console.log('');
      console.log('   1) AllStar');
      console.log('   2) EchoLink');
      console.log('   3) Digital (DMR / YSF / NXDN / P25 / D-STAR / M17)');
      console.log('   4) Favorites');
      console.log('   5) Disconnect current link');
      console.log('   6) Disconnect ALL (ilink6)');
      console.log(
        `   7) Disconnect before linking:  [${lm.cfg.disconnectFirst ? C.g('x') : ' '}]`
      );
      console.log('   8) Status');
      console.log('   0) Quit');
      console.log('');

      const choice = await ask('  > ');
      try {
        switch (choice) {
          case '1': {
            const n = await ask('  AllStar node: ');
            if (!n) break;
            const a = await ask('  (c)onnect or (d)isconnect? [c] ');
            await (a.toLowerCase().startsWith('d') ? lm.disconnectAllstar(n) : lm.connectAllstar(n));
            console.log(C.g('  ok'));
            break;
          }
          case '2': {
            const n = await ask('  EchoLink node: ');
            if (!n) break;
            const a = await ask('  (c)onnect or (d)isconnect? [c] ');
            await (a.toLowerCase().startsWith('d') ? lm.disconnectEcholink(n) : lm.connectEcholink(n));
            console.log(C.g('  ok'));
            break;
          }
          case '3': {
            lm.cfg.modes.forEach((m, i) => console.log(`   ${i + 1}) ${m}`));
            const mi = await ask('  Mode: ');
            if (!mi) break;
            const mode = /^\d+$/.test(mi) ? lm.cfg.modes[Number(mi) - 1] : mi;
            if (!mode) throw new Error('Invalid mode selection');
            const tg = await ask(`  ${mode} talkgroup / reflector: `);
            if (!tg) break;
            await lm.connectDigital(mode, tg);
            console.log(C.g('  ok'));
            break;
          }
          case '4': {
            if (!favorites.length) {
              console.log(C.y('  No favorites configured.'));
              break;
            }
            favorites.forEach((f, i) => console.log(`   ${i + 1}) ${C.b(f.name)}  ${describe(f)}`));
            const fi = await ask('  Favorite: ');
            const f = favorites[Number(fi) - 1];
            if (!f) break;
            await lm.connect(f);
            console.log(C.g('  ok'));
            break;
          }
          case '5':
            await lm.disconnect();
            console.log(C.g('  ok'));
            break;
          case '6':
            await lm.disconnectAll();
            console.log(C.g('  ok'));
            break;
          case '7':
            lm.setDisconnectFirst(!lm.cfg.disconnectFirst);
            break;
          case '8':
            printStatus(await lm.status());
            break;
          case '0':
          case 'q':
            bail();
            break;
          default:
            break;
        }
      } catch (err) {
        console.log(C.r(`  error: ${err.message}`));
      }
    }
  } finally {
    rl.close();
  }
}

main().catch((err) => fail(err));
