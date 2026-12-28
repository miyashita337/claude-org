'use strict';
// The one place org tokens are read from. An org is saved as either
//   <name>.op     a reference to a 1Password item (nothing secret on disk), or
//   <name>.token  the token itself, in plaintext.
// With both, .op is used and the .token is never a fallback: quietly using the
// plaintext would hide that 1Password was refused or is misconfigured.
const fs = require('fs');
const path = require('path');
const { tokenDir, validOrgName, scanOrgs, tokenFileProblem, refFileProblem } = require('./config');
const { opRead } = require('./op');

// After a failed 1Password read, how long the proxy leaves that org alone. A
// request can reach the org every few seconds, and each read may put an
// approval prompt on the user's screen.
const OP_RETRY_MS = 10 * 60 * 1000;

// <name>.op: one op://vault/item/field line, optionally account=<account> (for
// `op --account`); blank lines and # comments are ignored. The content is not
// echoed in the error: a token may have been pasted there by mistake.
function parseRef(text, file) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  const refs = lines.filter(l => /^op:\/\/[^/]+\/[^/]+\/.+$/.test(l));
  const accounts = lines.map(l => l.match(/^account=(\S+)$/)).filter(Boolean).map(m => m[1]);
  if (refs.length !== 1 || accounts.length > 1 || refs.length + accounts.length !== lines.length) {
    throw new Error(`${file} には op://vault/item/field の参照を 1 行だけ書いてください（必要なら account=<アカウント> の行を足せます）`);
  }
  return { ref: refs[0], account: accounts[0] || '' };
}

// opts: dir, report(message) for warnings, op / timeoutMs / retryMs (tests).
function createTokenStore(opts = {}) {
  const dir = opts.dir || tokenDir();
  const report = opts.report || (m => console.error(`claude-org: ${m}`));
  const values = new Map();   // org -> token from 1Password, in memory only
  const pending = new Map();  // org -> the read in progress, shared by callers
  const failures = new Map(); // org -> { error, until }
  const rejected = new Map(); // org -> the last token the API answered 401 to

  // Map of org name -> 'op' | 'token', sorted by name. Throws when the
  // directory cannot be read.
  const scan = () => scanOrgs(dir, report);
  const refFile = name => path.join(dir, `${name}.op`);
  // lstat, and only "no such file" counts as absent: a .op that cannot be read
  // (a broken link, no permission) must not make the plaintext be used.
  function isOp(name) {
    try {
      fs.lstatSync(refFile(name));
      return true;
    } catch (e) {
      return e.code !== 'ENOENT';
    }
  }

  function readTokenFile(name) {
    const f = path.join(dir, `${name}.token`);
    let raw = '';
    try {
      raw = fs.readFileSync(f, 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT') throw new Error(`cannot read token file ${f}: ${e.code}`);
    }
    if (!raw.trim()) {
      const e = new Error(`token file not found: ${f}`);
      e.hint = `取得: claude setup-token でブラウザから org '${name}' を選び、出力トークンを ${f} に保存（改行なし）`;
      throw e;
    }
    const problem = tokenFileProblem(f);
    if (problem) throw new Error(`token file ${f} ${problem}`);
    return raw.replace(/[\r\n]/g, '');
  }

  async function readFrom1Password(name) {
    const f = refFile(name);
    let problem, text;
    try {
      problem = refFileProblem(f);
      text = fs.readFileSync(f, 'utf8');
    } catch (e) {
      throw new Error(`cannot read reference file ${f}: ${e.code}`);
    }
    if (problem) throw new Error(`reference file ${f} ${problem}`);
    const token = await opRead(parseRef(text, f), opts);
    // Not renewed yet: sending it again would only give another 401 and, with
    // it, another read.
    if (token === rejected.get(name)) throw new Error('1Password にあるのは API に拒否されたトークンのままです。claude setup-token で再発行し、1Password のアイテムを更新してください');
    return token;
  }

  // The org's token; rejects with a message that is safe to show and log. A
  // .token file is read every time (an overwritten one is picked up at once).
  async function read(name) {
    if (!validOrgName(name)) throw new Error(`invalid org name "${name}" (letters, digits, _ and - only)`);
    if (!isOp(name)) return readTokenFile(name);
    if (values.has(name)) return values.get(name);
    if (pending.has(name)) return pending.get(name);
    const failed = failures.get(name);
    if (failed && Date.now() < failed.until) throw failed.error;
    const p = readFrom1Password(name).then(
      token => { values.set(name, token); failures.delete(name); return token; },
      error => { failures.set(name, { error, until: Date.now() + (opts.retryMs || OP_RETRY_MS) }); throw error; },
    ).finally(() => pending.delete(name));
    pending.set(name, p);
    return p;
  }

  // Forget a value the API rejected, so the next read fetches the renewed one.
  // `token` is the rejected value: a late 401 must not drop a newer one. Returns
  // false in that case (the org itself is fine).
  function drop(name, token) {
    if (values.has(name) && values.get(name) !== token) return false;
    if (values.delete(name)) rejected.set(name, token);
    return true;
  }

  return { scan, read, drop, isOp, refFile };
}

// One store per process for probe / status / watch, so an org is read from
// 1Password once however often it is probed.
let shared = null;
async function readToken(name) {
  shared = shared || createTokenStore();
  try {
    return await shared.read(name);
  } catch (e) {
    console.error(`claude-org: ${name}: ${e.message}`);
    if (e.hint) console.error(`  ${e.hint}`);
    return null;
  }
}

module.exports = { createTokenStore, readToken };
