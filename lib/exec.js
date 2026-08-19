'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Use the configured absolute path if it is executable, else fall back to $PATH. */
function resolveBin(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return p;
  } catch {
    return path.basename(p);
  }
}

function pretty(cmd, args) {
  return [cmd, ...args.map((a) => (/[\s*]/.test(a) ? `"${a}"` : a))].join(' ');
}

/**
 * Run a command. Args are passed as an array — never through a shell — so
 * node numbers / talkgroups can't turn into shell metacharacters.
 */
function run(cmd, args, opts = {}) {
  const { timeout = 15000, dryRun = false, onLog } = opts;
  const line = pretty(cmd, args);

  if (onLog) onLog(`${dryRun ? 'DRY ' : 'EXEC'} ${line}`);
  if (dryRun) return Promise.resolve({ cmd: line, stdout: '', stderr: '', dryRun: true });

  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const msg =
          err.code === 'ENOENT'
            ? `Not found or not executable: ${cmd}`
            : err.killed
              ? `Timed out after ${timeout}ms: ${line}`
              : `Command failed: ${line}\n${(stderr || err.message).trim()}`;
        const e = new Error(msg);
        e.cmd = line;
        e.stdout = stdout;
        e.stderr = stderr;
        e.cause = err;
        return reject(e);
      }
      resolve({ cmd: line, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

module.exports = { run, sleep, resolveBin };
