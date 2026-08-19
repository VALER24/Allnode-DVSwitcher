'use strict';

const rptconf = require('./lib/rptconf');
const { run, sleep, resolveBin } = require('./lib/exec');
const State = require('./lib/state');

const RE_NODE = /^\d{1,7}$/;
const RE_TUNE = /^[A-Za-z0-9]{1,16}$/; // 3100, 91, REF001C, XLX307A ...

const DEFAULTS = {
  rptConf: '/etc/asterisk/rpt.conf',
  asterisk: '/usr/sbin/asterisk',
  dvswitchScript: '/opt/MMDVM_Bridge/DVSwitch.sh',

  // "bare"       -> DVSwitch.sh DMR   /  DVSwitch.sh 3100      (as specified)
  // "subcommand" -> DVSwitch.sh mode DMR / DVSwitch.sh tune 3100 (stock DVSwitch)
  dvswitchArgStyle: 'bare',

  node: null,        // null = auto-detect from rpt.conf
  bridgeNode: null,  // null = auto-detect (the sub-2000 stanza), else 1995
  minNode: 2000,

  disconnectFirst: true, // the "ilink6 before linking" checkbox
  modes: ['DMR', 'YSF', 'NXDN', 'P25', 'DSTAR', 'M17'],

  delays: {
    afterDisconnect: 750,     // let ilink6 settle
    afterBridgeConnect: 1000, // let *3<bridge> come up before switching mode
    afterMode: 1500,          // MMDVM_Bridge needs a beat after a mode change
  },

  stateFile: '/var/lib/allnode/dvswitch-changer.json',
  timeout: 15000,
  dryRun: false,
  onLog: null,
};

class LinkManager {
  constructor(config = {}) {
    this.cfg = {
      ...DEFAULTS,
      ...config,
      delays: { ...DEFAULTS.delays, ...(config.delays || {}) },
    };
    this.state = new State(this.cfg.stateFile);
    if (typeof this.state.data.disconnectFirst === 'boolean' && config.disconnectFirst === undefined) {
      this.cfg.disconnectFirst = this.state.data.disconnectFirst;
    }
    this.node = null;
    this.bridgeNode = null;
    this.detected = null;
  }

  log(msg) {
    if (typeof this.cfg.onLog === 'function') this.cfg.onLog(msg);
  }

  /** Resolve node numbers. Call once before anything else. */
  init() {
    if (this.cfg.node) {
      this.node = Number(this.cfg.node);
      this.bridgeNode = this.cfg.bridgeNode ? Number(this.cfg.bridgeNode) : null;
      if (!this.bridgeNode) {
        try {
          this.bridgeNode = rptconf.detect(this.cfg.rptConf, this.cfg.minNode).bridgeNode;
        } catch {
          this.bridgeNode = 1995;
        }
      }
      return this;
    }

    const d = rptconf.detect(this.cfg.rptConf, this.cfg.minNode);
    this.detected = d;
    this.node = d.node;
    this.bridgeNode = this.cfg.bridgeNode ? Number(this.cfg.bridgeNode) : d.bridgeNode || 1995;

    if (d.candidates.length > 1) {
      this.log(
        `WARN  multiple nodes >= ${this.cfg.minNode} found (${d.candidates.join(', ')}); ` +
          `using the last stanza: ${this.node}`
      );
    }
    this.log(`node=${this.node} bridge=${this.bridgeNode} (from ${this.cfg.rptConf})`);
    return this;
  }

  _assertReady() {
    if (!this.node) throw new Error('LinkManager.init() has not been called');
  }

  // ---------------------------------------------------------------- primitives

  /** asterisk -rx "rpt fun <NODE> <fun>" */
  _rpt(fun) {
    this._assertReady();
    return run(resolveBin(this.cfg.asterisk), ['-rx', `rpt fun ${this.node} ${fun}`], {
      timeout: this.cfg.timeout,
      dryRun: this.cfg.dryRun,
      onLog: (m) => this.log(m),
    });
  }

  /** /opt/MMDVM_Bridge/DVSwitch.sh <...> */
  _dv(kind, value) {
    const sub = this.cfg.dvswitchArgStyle === 'subcommand';
    let args;
    if (kind === 'disconnect') args = ['disconnect'];
    else if (sub) args = [kind, String(value)];
    else args = [String(value)];

    return run(resolveBin(this.cfg.dvswitchScript), args, {
      timeout: this.cfg.timeout,
      dryRun: this.cfg.dryRun,
      onLog: (m) => this.log(m),
    });
  }

  static validNode(n) {
    return RE_NODE.test(String(n).trim());
  }

  normalizeMode(mode) {
    const m = String(mode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    const known = this.cfg.modes.map((x) => x.toUpperCase().replace(/[^A-Z0-9]/g, ''));
    const i = known.indexOf(m);
    if (i === -1) throw new Error(`Unknown mode "${mode}". Known modes: ${this.cfg.modes.join(', ')}`);
    return this.cfg.modes[i];
  }

  // ------------------------------------------------------------------ actions

  /** ilink6 — drop every AllStar link (and the DVSwitch side too, by default). */
  async disconnectAll({ includeDigital = true } = {}) {
    await this._rpt('ilink6');
    if (includeDigital) {
      try {
        await this._dv('disconnect');
      } catch (err) {
        this.log(`WARN  DVSwitch disconnect failed (ignored): ${err.message}`);
      }
    }
    this.state.clear();
    return { ok: true, action: 'disconnect-all' };
  }

  async connectAllstar(node, opts = {}) {
    const n = String(node).trim();
    if (!LinkManager.validNode(n)) throw new Error(`Invalid AllStar node: ${node}`);
    await this._maybeDisconnectFirst(opts);
    await this._rpt(`*3${n}`);
    return this.state.set({ type: 'allstar', target: n, at: new Date().toISOString() });
  }

  async disconnectAllstar(node) {
    const n = String(node ?? this._currentTarget('allstar')).trim();
    if (!LinkManager.validNode(n)) throw new Error(`Invalid AllStar node: ${node}`);
    await this._rpt(`*1${n}`);
    this._clearIfCurrent('allstar', n);
    return { ok: true, action: 'disconnect', type: 'allstar', target: n };
  }

  async connectEcholink(node, opts = {}) {
    const n = String(node).trim();
    if (!LinkManager.validNode(n)) throw new Error(`Invalid EchoLink node: ${node}`);
    await this._maybeDisconnectFirst(opts);
    await this._rpt(`*33${n}`);
    return this.state.set({ type: 'echolink', target: n, at: new Date().toISOString() });
  }

  async disconnectEcholink(node) {
    const n = String(node ?? this._currentTarget('echolink')).trim();
    if (!LinkManager.validNode(n)) throw new Error(`Invalid EchoLink node: ${node}`);
    await this._rpt(`*13${n}`);
    this._clearIfCurrent('echolink', n);
    return { ok: true, action: 'disconnect', type: 'echolink', target: n };
  }

  /**
   * Digital / DVSwitch: bridge AllStar to the DVSwitch node, set the mode,
   * then tune the talkgroup or reflector.
   */
  async connectDigital(mode, tune, opts = {}) {
    const m = this.normalizeMode(mode);
    const t = String(tune).trim();
    if (!RE_TUNE.test(t)) throw new Error(`Invalid talkgroup/reflector: ${tune}`);

    await this._maybeDisconnectFirst(opts);

    await this._rpt(`*3${this.bridgeNode}`);
    await this._wait('afterBridgeConnect');

    await this._dv('mode', m);
    await this._wait('afterMode');

    await this._dv('tune', t);

    return this.state.set({
      type: 'digital',
      mode: m,
      target: t,
      bridgeNode: this.bridgeNode,
      at: new Date().toISOString(),
    });
  }

  async disconnectDigital() {
    await this._rpt('ilink6');
    await this._dv('disconnect');
    this._clearIfCurrent('digital');
    return { ok: true, action: 'disconnect', type: 'digital' };
  }

  // ----------------------------------------------------------------- dispatch

  /** connect({type:'allstar', target:'40894'}) / {type:'digital', mode:'DMR', target:'3100'} */
  connect(target = {}) {
    switch (String(target.type || '').toLowerCase()) {
      case 'allstar':
        return this.connectAllstar(target.target ?? target.node, target);
      case 'echolink':
      case 'el':
        return this.connectEcholink(target.target ?? target.node, target);
      case 'digital':
      case 'dvswitch':
      case 'dv':
        return this.connectDigital(target.mode, target.target ?? target.talkgroup, target);
      default:
        throw new Error(`Unknown link type: ${target.type}`);
    }
  }

  disconnect(target = null) {
    const t = target || this.state.current;
    if (!t) throw new Error('Nothing recorded as connected — use disconnect-all instead');
    switch (String(t.type || '').toLowerCase()) {
      case 'allstar':
        return this.disconnectAllstar(t.target ?? t.node);
      case 'echolink':
      case 'el':
        return this.disconnectEcholink(t.target ?? t.node);
      case 'digital':
      case 'dvswitch':
      case 'dv':
        return this.disconnectDigital();
      default:
        throw new Error(`Unknown link type: ${t.type}`);
    }
  }

  setDisconnectFirst(on) {
    this.cfg.disconnectFirst = !!on;
    this.state.data.disconnectFirst = !!on;
    this.state.save();
    return this.cfg.disconnectFirst;
  }

  /** Detected nodes, remembered link, and live `rpt nodes` output. */
  async status() {
    this._assertReady();
    const out = {
      node: this.node,
      bridgeNode: this.bridgeNode,
      disconnectFirst: this.cfg.disconnectFirst,
      current: this.state.current,
      stateFile: this.state.file,
      rptConf: this.cfg.rptConf,
      detected: this.detected ? this.detected.all : null,
      links: null,
      error: null,
    };
    if (this.cfg.dryRun) return out;
    try {
      const r = await run(resolveBin(this.cfg.asterisk), ['-rx', `rpt nodes ${this.node}`], {
        timeout: this.cfg.timeout,
      });
      out.links = r.stdout.trim();
    } catch (err) {
      out.error = err.message;
    }
    return out;
  }

  // ----------------------------------------------------------------- internals

  async _maybeDisconnectFirst(opts = {}) {
    const on = opts.disconnectFirst !== undefined ? opts.disconnectFirst : this.cfg.disconnectFirst;
    if (!on) return;
    await this.disconnectAll({ includeDigital: true });
    await this._wait('afterDisconnect');
  }

  _wait(key) {
    const ms = this.cfg.delays[key] || 0;
    return this.cfg.dryRun || !ms ? Promise.resolve() : sleep(ms);
  }

  _currentTarget(type) {
    const c = this.state.current;
    if (!c || c.type !== type) throw new Error(`No ${type} link recorded — pass the node number explicitly`);
    return c.target;
  }

  _clearIfCurrent(type, target) {
    const c = this.state.current;
    if (c && c.type === type && (target === undefined || String(c.target) === String(target))) {
      this.state.clear();
    }
  }
}

module.exports = { LinkManager, DEFAULTS, rptconf };
