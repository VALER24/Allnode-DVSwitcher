'use strict';

/**
 * Minimal Asterisk rpt.conf reader.
 *
 * Only job: figure out which node stanza is the *real* node and which one is
 * the DVSwitch bridge. An ASL3 + DVSwitch box has two numeric stanzas near the
 * bottom of rpt.conf, e.g.:
 *
 *   [1995]      <- DVSwitch / MMDVM_Bridge side
 *   ...
 *   [57686]     <- the actual AllStar node
 *
 * Anything >= minNode (default 2000) is the real node; anything below it is
 * treated as the bridge. #include directives (with globs) are followed.
 */

const fs = require('fs');
const path = require('path');

const SECTION_RE = /^\s*\[([^\]]+)\]/;
const INCLUDE_RE = /^\s*#include\s*=?\s*["']?([^"'\s;]+)["']?/i;

function globExpand(pattern) {
  if (!/[*?]/.test(pattern)) return [pattern];
  const dir = path.dirname(pattern);
  const base = path.basename(pattern);
  const rx = new RegExp(
    '^' +
      base
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.') +
      '$'
  );
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => rx.test(f))
      .sort()
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

function readLines(file, seen = new Set()) {
  const real = path.resolve(file);
  if (seen.has(real)) return []; // include loop guard
  seen.add(real);

  let raw;
  try {
    raw = fs.readFileSync(real, 'utf8');
  } catch (err) {
    if (seen.size === 1) {
      const e = new Error(`Cannot read ${real}: ${err.message}`);
      e.code = 'ERPTCONF';
      throw e;
    }
    return []; // a missing #include target is not fatal
  }

  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const inc = line.match(INCLUDE_RE);
    if (inc) {
      const target = path.isAbsolute(inc[1])
        ? inc[1]
        : path.join(path.dirname(real), inc[1]);
      for (const f of globExpand(target)) out.push(...readLines(f, seen));
      continue;
    }
    out.push(line);
  }
  return out;
}

/** Every purely-numeric [stanza] in file order, de-duplicated. */
function numericSections(file) {
  const seen = new Set();
  const nodes = [];
  for (const line of readLines(file)) {
    const m = line.match(SECTION_RE);
    if (!m) continue;
    const name = m[1].trim();
    if (!/^\d+$/.test(name)) continue; // skip [general], [functions], [nodes], [57686-x]...
    if (seen.has(name)) continue;
    seen.add(name);
    nodes.push(Number(name));
  }
  return nodes;
}

/**
 * @returns {{node:number, bridgeNode:number|null, candidates:number[], all:number[]}}
 */
function detect(file, minNode = 2000) {
  const all = numericSections(file);
  if (!all.length) {
    const e = new Error(`No node stanzas found in ${file}`);
    e.code = 'ENONODES';
    throw e;
  }

  const candidates = all.filter((n) => n >= minNode);
  const bridges = all.filter((n) => n < minNode);

  if (!candidates.length) {
    const e = new Error(
      `No node >= ${minNode} in ${file} (found: ${all.join(', ')}). ` +
        `Override with --node=<n> or "node" in the config file.`
    );
    e.code = 'ENOMAINNODE';
    throw e;
  }

  return {
    // "at the bottom" -> last matching stanza wins
    node: candidates[candidates.length - 1],
    bridgeNode: bridges.length ? bridges[bridges.length - 1] : null,
    candidates,
    all,
  };
}

module.exports = { detect, numericSections, readLines };
