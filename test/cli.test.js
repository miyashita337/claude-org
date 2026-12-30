'use strict';
// Port of the original bash test suite (test_claude_org.sh) cases T1-T14 to node:test.
// Mapping is documented in the PR body (AC-2).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { tmpdir, makeTokenDir, makeClaudeStub, runBin } = require('./helpers');

const README = require('fs').readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');

const TOKENS = { team: 'sk-ant-oat01-dummy-team', other: 'sk-ant-oat01-dummy-other\n' };

function env(extra = {}) {
  const stub = makeClaudeStub(path.join(tmpdir(), 'bin'));
  const dir = makeTokenDir(TOKENS);
  return {
    CLAUDE_ORG_TOKEN_DIR: dir,
    PATH: stub + path.delimiter + process.env.PATH,
    ...extra,
  };
}

const now = () => Math.floor(Date.now() / 1000);
const HHMM = /^[0-2][0-9]:[0-5][0-9]$/;

// T1: probe allowed -> exit 0, status=allowed
test('T1: probe allowed exits 0 with canonical line', () => {
  const r = runBin(['probe', 'team'], env({ CLAUDE_ORG_FORCE_PROBE: 'allowed' }));
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout.trim(), 'status=allowed 5h_util=? 5h_reset=? 5h_reset_local=?');
});

// T2: probe rejected:<epoch> -> exit 1, epoch and local HH:MM shown
test('T2: probe rejected shows epoch and local reset time', () => {
  const epoch = now() + 3600;
  const r = runBin(['probe', 'team'], env({ CLAUDE_ORG_FORCE_PROBE: `rejected:${epoch}` }));
  assert.strictEqual(r.status, 1);
  assert.match(r.stdout, /status=rejected /);
  assert.match(r.stdout, new RegExp(`5h_reset=${epoch} `));
  const m = r.stdout.match(/5h_reset_local=(\S+)/);
  assert.ok(m && HHMM.test(m[1]), `local time missing: ${r.stdout}`);
});

// T3: rejected_until:<past> -> flips to allowed
test('T3: rejected_until in the past becomes allowed', () => {
  const r = runBin(['probe', 'team'], env({ CLAUDE_ORG_FORCE_PROBE: `rejected_until:${now() - 10}` }));
  assert.strictEqual(r.status, 0);
  assert.match(r.stdout, /^status=allowed/);
});

// T4: rejected_until:<future> -> still rejected
test('T4: rejected_until in the future stays rejected', () => {
  const r = runBin(['probe', 'team'], env({ CLAUDE_ORG_FORCE_PROBE: `rejected_until:${now() + 3600}` }));
  assert.strictEqual(r.status, 1);
  assert.match(r.stdout, /^status=rejected/);
});

// T5: probe with no arg follows CLAUDE_ORG_PREFER (forced: no token needed)
test('T5: probe default arg follows CLAUDE_ORG_PREFER', () => {
  const r = runBin(['probe'], env({ CLAUDE_ORG_PREFER: 'nonexistent', CLAUDE_ORG_FORCE_PROBE: 'allowed' }));
  assert.strictEqual(r.status, 0, r.stderr);
});

// #51 AC-7: the launches that put an org token into claude's environment are
// gone. They exit 1, point at `proxy`, and never start claude.
for (const args of [['auto', '--resume'], ['pick'], ['team', '--resume'], ['other', '-p', 'hello'], ['default']]) {
  test(`T9: removed launch "${args.join(' ')}" exits 1, names proxy, does not start claude`, () => {
    const r = runBin(args, env({ CLAUDE_ORG_PREFER: 'team', CLAUDE_ORG_FORCE_PROBE: 'allowed' }));
    assert.strictEqual(r.status, 1);
    assert.strictEqual(r.stdout, '', 'claude was started');
    assert.match(r.stderr, /claude-org proxy/);
    assert.doesNotMatch(r.stderr, /dummy-team|dummy-other/);
  });
}

test('T10: a removed <name> launch says how to prefer that org', () => {
  const r = runBin(['team'], env());
  assert.match(r.stderr, /CLAUDE_ORG_PREFER=team/);
});

test('T11: reading a .token file trims a trailing newline', async () => {
  const { createTokenStore } = require('../lib/tokens');
  assert.strictEqual(await createTokenStore({ dir: makeTokenDir(TOKENS) }).read('other'), 'sk-ant-oat01-dummy-other');
});

test('T12: an unknown command exits 1 and is not echoed as an org', () => {
  const r = runBin(['nosuch'], env());
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /unknown command "nosuch"/);
  assert.strictEqual(r.stdout, '');
});

test('T12a: a mistyped argument that may be a secret is not echoed', () => {
  const r = runBin(['sk-ant-oat01-dummy-pasted-by-mistake'], env());
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /unknown command/);
  assert.doesNotMatch(r.stderr, /pasted-by-mistake/);
});

test('status: the default org is checked without a token inherited from the shell', () => {
  const js = "console.log(JSON.stringify({ orgName: process.env.CLAUDE_CODE_OAUTH_TOKEN || 'login' }));";
  const stub = makeClaudeStub(path.join(tmpdir(), 'bin'), js);
  const r = runBin(['status'], env({
    PATH: stub + path.delimiter + process.env.PATH,
    CLAUDE_CODE_OAUTH_TOKEN: 'dummy-inherited',
    CLAUDE_ORG_FORCE_PROBE: 'allowed',
  }));
  assert.match(r.stdout, /== default \(no env\) ==\n\{"orgName":"login"\}/);
});

test('T12b: probe of an org without a token file exits 1', () => {
  const r = runBin(['probe', 'nosuch'], env());
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /token file not found/);
});

// T13: list -> saved org names, no extension, sorted
test('T13: list prints sorted org names', () => {
  const r = runBin(['list'], env());
  assert.strictEqual(r.stdout, 'other\nteam\n');
});

// T14.1: no args -> usage, exit 2
test('T14.1: no args prints usage and exits 2', () => {
  const r = runBin([], env());
  assert.strictEqual(r.status, 2);
  assert.match(r.stdout, /claude-org proxy/);
  assert.doesNotMatch(r.stdout, /claude-org (auto|<name>)/);
});

// T14.2 (exception): --help -> usage, exit 0 (CLI convention; was exit 2 in bash)
test('T14.2: --help prints usage and exits 0', () => {
  for (const flag of ['--help', '-h', 'help']) {
    const r = runBin([flag], env());
    assert.strictEqual(r.status, 0, flag);
    assert.match(r.stdout, /claude-org proxy/);
    assert.doesNotMatch(r.stdout, /claude-org (auto|<name>)/);
  }
});

// A 429 also reaches claude when the other orgs' tokens cannot be read (O10d),
// so neither text may promise that every org is limited.
test('T14.4: help and README say when claude gets the last 429', () => {
  for (const text of [runBin(['--help'], {}).stdout, README]) {
    assert.doesNotMatch(text, /only\s+when\s+every\s+org\s+is\s+limited/i);
    assert.match(text, /cannot\s+be\s+read\)/);
  }
});

// Saved orgs are listed again for every request, but the 1Password variables
// are taken out of claude's environment only at launch.
test('T14.5: README tells to restart proxy when moving to .op', () => {
  assert.match(README.split('\n').find(l => l.startsWith('**Moving from `.token` files**')), /quit.*proxy.*start/i);
});

// T14.3: usage text does not leak source code
test('T14.3: usage output contains no source artifacts', () => {
  const r = runBin([], env());
  assert.doesNotMatch(r.stdout, /process\.exit|require\(|module\.exports/);
});

// Prefer resolution (new behavior): no env -> first token alphabetically;
// CLAUDE_ORG_ORDER head; no tokens -> error exit 1 with guidance.
test('prefer falls back to first token org alphabetically', () => {
  const r = runBin(['watch'], env({ CLAUDE_ORG_FORCE_PROBE: 'allowed' }));
  assert.match(r.stdout, / other 復活/);
});

test('prefer falls back to CLAUDE_ORG_ORDER head', () => {
  const r = runBin(['watch'], env({ CLAUDE_ORG_ORDER: 'team,other', CLAUDE_ORG_FORCE_PROBE: 'allowed' }));
  assert.match(r.stdout, / team 復活/);
});

test('no tokens at all -> exit 1 with setup guidance', () => {
  const empty = tmpdir();
  const r = runBin(['probe'], { CLAUDE_ORG_TOKEN_DIR: empty });
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /no org tokens found/);
});
