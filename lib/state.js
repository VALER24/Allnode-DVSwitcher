'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const EMPTY = { current: null, disconnectFirst: null, updatedAt: null };

/**
 * Tiny JSON state file. Remembers the active link so `disconnect` can build the
 * right *1 / *13 command, and remembers the "disconnect first" toggle.
 * Never fatal — if the path isn't writable we fall back to the user's home dir,
 * and if that fails too we just run stateless.
 */
class State {
  constructor(file) {
    this.file = file;
    this.fallback = path.join(os.homedir() || '/tmp', '.dvswitch-changer.json');
    this.data = { ...EMPTY };
    this.readonly = false;
    this.load();
  }

  load() {
    for (const f of [this.file, this.fallback]) {
      try {
        this.data = { ...EMPTY, ...JSON.parse(fs.readFileSync(f, 'utf8')) };
        this.file = f;
        return this.data;
      } catch {
        /* try next */
      }
    }
    return this.data;
  }

  save() {
    this.data.updatedAt = new Date().toISOString();
    for (const f of [this.file, this.fallback]) {
      try {
        fs.mkdirSync(path.dirname(f), { recursive: true });
        const tmp = `${f}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2) + '\n', { mode: 0o644 });
        fs.renameSync(tmp, f); // atomic
        this.file = f;
        this.readonly = false;
        return true;
      } catch {
        /* try next */
      }
    }
    this.readonly = true;
    return false;
  }

  get current() {
    return this.data.current;
  }

  set(current) {
    this.data.current = current;
    this.save();
    return current;
  }

  clear() {
    return this.set(null);
  }
}

module.exports = State;
