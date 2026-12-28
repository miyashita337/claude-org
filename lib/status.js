'use strict';
const { spawnClaude } = require('./claude-spawn');
const { childEnv } = require('./launch');
const { listOrgs } = require('./config');
const { readToken } = require('./tokens');
const { opAuthUnset } = require('./op');
const { probe } = require('./probe');

const KEYS_RE = /"(loggedIn|authMethod|orgName|subscriptionType|email)"/;
const KEYS_RE_DEFAULT = /"(loggedIn|authMethod|orgName|subscriptionType)"/;

// Run `claude auth status` and return combined stdout+stderr (like 2>&1).
function authStatus(envExtra = {}) {
  return new Promise(resolve => {
    const child = spawnClaude(['auth', 'status'], {
      env: childEnv({ ...opAuthUnset(), ...envExtra }),
    });
    const chunks = [];
    child.stdout.on('data', c => chunks.push(c));
    child.stderr.on('data', c => chunks.push(c));
    child.on('error', () => resolve(''));
    child.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

// model: passed to probe (undefined -> CLAUDE_ORG_PROBE_MODEL or Haiku).
async function statusAll(model) {
  for (const name of listOrgs()) {
    const tok = await readToken(name);
    if (tok === null) continue;
    console.log(`== ${name} ==`);
    const out = await authStatus({ CLAUDE_CODE_OAUTH_TOKEN: tok });
    const lines = out.split('\n').filter(l => KEYS_RE.test(l));
    console.log(lines.length ? lines.join('\n') : '  (auth status failed)');
    const r = await probe(name, model);
    if (r.line) console.log(`  ${r.line}`);
  }
  console.log('== default (no env) ==');
  // A token in the calling shell would show that token's org as the default.
  const out = await authStatus({ CLAUDE_CODE_OAUTH_TOKEN: undefined });
  console.log(out.split('\n').filter(l => KEYS_RE_DEFAULT.test(l)).join('\n'));
  return 0;
}

module.exports = { statusAll };
