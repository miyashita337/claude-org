'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

function tokenDir() {
  return process.env.CLAUDE_ORG_TOKEN_DIR || path.join(os.homedir(), '.claude', 'org-tokens');
}

// An org name is used as a file name under the token dir, so anything that
// could leave the dir ("../x", "a/b") or confuse a shell is refused.
const ORG_NAME_RE = /^[\w-]+$/;
function validOrgName(name) {
  return typeof name === 'string' && ORG_NAME_RE.test(name);
}

// Saved orgs in `dir`: Map of name -> 'op' (<name>.op, a 1Password reference)
// or 'token' (<name>.token, plaintext), sorted by name; .op wins when both
// exist. Throws when the directory cannot be read. `report` gets each warning
// once per process: a file whose name is not a valid org name, and a plaintext
// token left next to its .op file.
const reported = new Set();
function scanOrgs(dir, report) {
  const once = (file, message) => {
    const key = path.join(dir, file);
    if (reported.has(key)) return;
    reported.add(key);
    report(message);
  };
  const found = new Map();
  for (const f of fs.readdirSync(dir)) {
    const m = f.match(/^(.*)\.(op|token)$/s);
    if (!m) continue;
    const [, name, kind] = m;
    if (!validOrgName(name)) {
      const shown = f.replace(/[^\w .@-]/g, '_').slice(0, 100);
      once(f, `ignoring ${path.join(dir, shown)}: not an org name (letters, digits, _ and - only)`);
      continue;
    }
    if (found.has(name)) {
      once(f, `${path.join(dir, `${name}.token`)} に平文のトークンが残っています（使うのは ${name}.op の方です）。1Password から読めることを確認したら削除してください`);
    }
    if (kind === 'op' || !found.has(name)) found.set(name, kind);
  }
  return new Map([...found].sort(([a], [b]) => (a < b ? -1 : 1)));
}

function listOrgs(dir = tokenDir()) {
  try {
    return [...scanOrgs(dir, m => console.error(`claude-org: ${m}`)).keys()];
  } catch {
    return []; // no token dir yet: no orgs saved
  }
}

// Why a token file must be private to the user: the proxy sends its content
// as a Bearer token, so a file another local user can read hands them that
// org. Returns '' when the file is fine, else the reason it is refused.
// Not checked on Windows (no POSIX mode bits there).
function tokenFileProblem(file) {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') return '';
  const st = fs.statSync(file);
  const me = process.getuid();
  if (st.uid !== me) return `is owned by uid ${st.uid}, not by you (uid ${me})`;
  if (st.mode & 0o077) return `is readable by other users (mode ${(st.mode & 0o777).toString(8)}); run: chmod 600 ${file}`;
  return '';
}

// A .op file holds no secret, but whoever can change it chooses the org (and so
// who receives the conversation). Returns '' when only the user can.
function refFileProblem(file) {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') return '';
  const st = fs.statSync(file);
  const me = process.getuid();
  if (st.uid !== me) return `is owned by uid ${st.uid}, not by you (uid ${me})`;
  if (st.mode & 0o022) return `is writable by other users (mode ${(st.mode & 0o777).toString(8)}); run: chmod 600 ${file}`;
  return '';
}

// Preferred org resolution order:
//   1. CLAUDE_ORG_PREFER
//   2. first entry of CLAUDE_ORG_ORDER
//   3. first saved org in the token dir (alphabetical, same rule as the proxy)
//   4. no tokens at all -> print setup guidance and exit 1
function resolvePrefer() {
  const prefer = (process.env.CLAUDE_ORG_PREFER || '').trim();
  if (prefer) return prefer;
  const order = (process.env.CLAUDE_ORG_ORDER || '').split(',').map(s => s.trim()).filter(Boolean);
  if (order.length) return order[0];
  const orgs = listOrgs();
  if (orgs.length) return orgs[0];
  console.error(`claude-org: no org tokens found in ${tokenDir()}`);
  console.error('  取得: claude setup-token で org を選び、README の Setup の手順で保存（1Password の参照なら <name>.op、平文なら <name>.token）');
  process.exit(1);
}

module.exports = { tokenDir, scanOrgs, listOrgs, resolvePrefer, validOrgName, tokenFileProblem, refFileProblem };
