'use strict';
// Reads one secret with the 1Password CLI (`op read`). The value goes only to
// the caller. What `op` prints is never repeated in an error: it names the
// user's vault and items, and a future version could print more.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

// A person has to notice and answer the approval prompt; a read without one
// takes about 2.5 s (#51).
const OP_TIMEOUT_MS = 90 * 1000;
const OP_OUTPUT_MAX_BYTES = 64 * 1024;

// What `op` writes to stderr -> what to tell the user. The texts are those in
// the op 2.42.0 binary. The first match wins: a wrapped error can carry both
// "could not read secret" and its cause.
const FAILURES = [
  [/authorization (prompt dismissed|denied|timeout)/i, '1Password で承認されませんでした。もう一度実行し、承認画面で承認してください'],
  [/no account found for filter/i, '.op ファイルの account= に書いたアカウントが 1Password CLI にありません'],
  [/not (currently )?signed in|no accounts configured/i, '1Password CLI がサインインしていません。1Password アプリの設定で CLI との連携を有効にしてください'],
  [/connecting to desktop app/i, '1Password アプリに接続できません。アプリを起動し、ロックを解除してください'],
  [/isn't an? (item|vault|field)|could not read secret/i, '参照先が 1Password に見つかりません。.op ファイルの op:// 参照を確認してください'],
];

// `op` on PATH, as an absolute path, or null. Looked up here rather than by
// spawn(), which on Windows tries the current directory first: a cloned repo
// could then supply its own op.exe. Relative PATH entries are skipped for the
// same reason.
function findOp(env = process.env) {
  const exe = process.platform === 'win32' ? 'op.exe' : 'op';
  const key = Object.keys(env).find(k => (process.platform === 'win32' ? k.toUpperCase() : k) === 'PATH');
  for (const entry of ((key && env[key]) || '').split(path.delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, '$1');
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, exe);
    try {
      if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      /* not in this directory */
    }
  }
  return null;
}

// opts.op (or CLAUDE_ORG_OP) names the op program instead of PATH; a .js file
// is run with node, which is how the tests supply a fake one.
function opRead({ ref, account }, opts = {}) {
  const op = opts.op || process.env.CLAUDE_ORG_OP || findOp();
  const timeoutMs = opts.timeoutMs || OP_TIMEOUT_MS;
  const notFound = () => new Error('1Password CLI（op）が見つかりません。インストールして PATH に入れてください');
  if (!op) return Promise.reject(notFound());
  if (!path.isAbsolute(op)) return Promise.reject(new Error('CLAUDE_ORG_OP には op の絶対パスを指定してください'));
  const args = ['read', '--no-newline', ...(account ? [`--account=${account}`] : []), ref];
  const [file, argv] = op.endsWith('.js') ? [process.execPath, [op, ...args]] : [op, args];
  return new Promise((resolve, reject) => {
    // No shell: the reference is one argument whatever characters it holds.
    let child;
    try {
      child = spawn(file, argv, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      // Thrown for an argument it cannot pass on (a NUL byte); its message
      // repeats the reference.
      reject(new Error(`1Password CLI（op）を起動できません（${e.code}）。.op ファイルの内容を確認してください`));
      return;
    }
    const out = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) {
      child[name].setEncoding('utf8');
      child[name].on('data', c => { if (out[name].length < OP_OUTPUT_MAX_BYTES) out[name] += c; });
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`1Password から ${Math.ceil(timeoutMs / 1000)} 秒以内に応答がありません。承認画面が出ていないか確認してください`));
    }, timeoutMs);
    child.on('error', e => {
      clearTimeout(timer);
      reject(e.code === 'ENOENT' ? notFound() : new Error(`1Password CLI（op）を起動できません（${e.code}）`));
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) {
        const known = FAILURES.find(([re]) => re.test(out.stderr));
        reject(new Error(known ? known[1] : `1Password CLI（op read）が失敗しました（終了コード ${code}）。同じ参照を op read で読めるか確認してください`));
        return;
      }
      const value = out.stdout.replace(/[\r\n]/g, '');
      if (!value) reject(new Error('1Password から読んだ値が空です。参照先のフィールドを確認してください'));
      else if (!/^[\x21-\x7e]+$/.test(value)) reject(new Error('1Password から読んだ値はトークンではないようです（空白などを含む）。参照先のフィールドを確認してください'));
      else resolve(value);
    });
  });
}

// Variables that let `op` read without anyone approving, as { name: undefined }
// for childEnv() to remove: claude must not get them.
function opAuthUnset() {
  const keys = Object.keys(process.env).filter(k => /^OP_(SERVICE_ACCOUNT_TOKEN|CONNECT_TOKEN|SESSION_.*)$/i.test(k));
  return Object.fromEntries(keys.map(k => [k, undefined]));
}

module.exports = { opRead, findOp, opAuthUnset };
