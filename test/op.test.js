'use strict';
// #51: org tokens read from 1Password through <name>.op reference files.
// Every test uses a fake `op`; the real 1Password CLI is never started.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { tmpdir, makeTokenDir, makeOpStub, addOpFiles, makeClaudeStub, runBinAsync } = require('./helpers');
const { createTokenStore } = require('../lib/tokens');
const { createProxy } = require('../lib/proxy');

const A = 'op://Private/org a/token';
const B = 'op://Private/org b/token';
const C = 'op://Private/org c/token';
const DISMISSED = '[ERROR] 2026/12/28 10:00:00 authorization prompt dismissed, please try again';
const BODY = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });

// Upstream that answers 401 for the tokens in `bad`, 429 (5h limit) for those
// in `limited`, and records every token.
async function startUpstream(t, bad = new Set(), limited = new Set()) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const tok = (req.headers.authorization || '').replace('Bearer ', '');
    seen.push(tok);
    req.resume();
    res.writeHead(bad.has(tok) ? 401 : limited.has(tok) ? 429 : 200,
      { 'anthropic-ratelimit-unified-5h-status': limited.has(tok) ? 'rejected' : 'allowed' });
    res.end('{}');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

async function startProxy(t, { dir, op, upstream, order = [], ...storeOpts }) {
  const logs = [];
  const log = { write: s => { logs.push(s); return true; } };
  const tokens = createTokenStore({ dir, op, report: m => logs.push(m), ...storeOpts });
  const { server } = createProxy({ tokenDir: dir, tokens, order, upstream, secret: 's', allowAnyUpstream: true, log });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const post = signal => fetch(`http://127.0.0.1:${server.address().port}/v1/messages`, {
    method: 'POST', headers: { authorization: 'Bearer s' }, body: BODY, signal,
  });
  return { post, logs };
}

function cliEnv(dir, stub, extra = {}) {
  const bin = makeClaudeStub(path.join(tmpdir(), 'bin'));
  return { PATH: bin + path.delimiter + process.env.PATH, CLAUDE_ORG_TOKEN_DIR: dir, CLAUDE_ORG_OP: stub.op, ...extra };
}

test('O1: op is called with --no-newline, the reference as one argument, and the account', async () => {
  const stub = makeOpStub({ [A]: 'tok-a\n', [B]: 'tok-b' });
  const dir = addOpFiles(makeTokenDir({}), { a: `\uFEFF# work org\r\n${A}\r\naccount=my.example\r\n`, b: B });
  const s = createTokenStore({ dir, op: stub.op });
  assert.strictEqual(await s.read('a'), 'tok-a');
  assert.strictEqual(await s.read('b'), 'tok-b');
  assert.deepStrictEqual(stub.calls(), [['read', '--no-newline', '--account=my.example', A], ['read', '--no-newline', B]]);
});

test('O2: the value is kept in memory, and concurrent reads share one op', async () => {
  const stub = makeOpStub({ [A]: 'tok-a' });
  const s = createTokenStore({ dir: addOpFiles(makeTokenDir({}), { a: A }), op: stub.op });
  await Promise.all([s.read('a'), s.read('a')]);
  await s.read('a');
  assert.strictEqual(stub.calls().length, 1);
  s.drop('a', 'some-older-token'); // a late 401 for an old value keeps the new one
  await s.read('a');
  assert.strictEqual(stub.calls().length, 1);
  s.drop('a', 'tok-a');
  stub.set({ [A]: 'tok-a2' });
  await s.read('a');
  assert.strictEqual(stub.calls().length, 2);
});

test('O3: each kind of op failure is named, and op output is not repeated', async () => {
  const cases = {
    dismissed: [DISMISSED, /承認されませんでした/],
    timedout: ['[ERROR] authorization timeout', /承認されませんでした/],
    signedout: ['[ERROR] account is not signed in', /サインインしていません/],
    noaccount: ['No accounts configured for use with 1Password CLI.', /サインインしていません/],
    app: ['[ERROR] connecting to desktop app: read: connection reset', /1Password アプリに接続できません/],
    missing: [`[ERROR] could not read secret '${A}': "x" isn't an item in the "Private" vault`, /見つかりません/],
    account: ['[ERROR] no account found for filter my.example', /account=/],
    other: ['[ERROR] something new SECRET-LOOKING', /終了コード 1/],
  };
  for (const [name, [stderr, expected]] of Object.entries(cases)) {
    const stub = makeOpStub({ [A]: { fail: stderr } });
    const s = createTokenStore({ dir: addOpFiles(makeTokenDir({}), { a: A }), op: stub.op });
    await assert.rejects(s.read('a'), e => {
      assert.match(e.message, expected, name);
      assert.doesNotMatch(e.message, /SECRET-LOOKING|ERROR/, name);
      return true;
    });
  }
});

test('O4: op missing, hanging, or printing something that is no token', async () => {
  const dir = addOpFiles(makeTokenDir({}), { a: A });
  await assert.rejects(createTokenStore({ dir, op: path.join(tmpdir(), 'no-such-op') }).read('a'), /1Password CLI.*見つかりません/);
  const t0 = Date.now();
  await assert.rejects(createTokenStore({ dir, op: makeOpStub({ [A]: { hang: true } }).op, timeoutMs: 500 }).read('a'), /応答がありません/);
  assert.ok(Date.now() - t0 < 10000);
  await assert.rejects(createTokenStore({ dir, op: makeOpStub({ [A]: '' }).op }).read('a'), /空/);
  await assert.rejects(createTokenStore({ dir, op: makeOpStub({ [A]: 'two words' }).op }).read('a'),
    e => /トークンではない/.test(e.message) && !/two words/.test(e.message));
});

test('O5: a .op file that holds no single op:// reference is refused without echoing it', async () => {
  const stub = makeOpStub({});
  const dir = addOpFiles(makeTokenDir({}), {
    a: 'sk-ant-oat01-dummy-pasted', b: `${A}\n${B}`, c: `${A}\nacount=x`, d: '', e: `${A}\naccount=`,
  });
  const s = createTokenStore({ dir, op: stub.op });
  for (const n of ['a', 'b', 'c', 'd', 'e']) {
    await assert.rejects(s.read(n), e => /op:\/\//.test(e.message) && !/pasted|acount/.test(e.message), n);
  }
  assert.strictEqual(stub.calls().length, 0);
});

test('O6: .op wins over .token, says the plaintext is still there, and never falls back to it', async () => {
  const stub = makeOpStub({ [A]: 'tok-from-op' });
  const dir = addOpFiles(makeTokenDir({ a: 'tok-plain' }), { a: A });
  const said = [];
  const s = createTokenStore({ dir, op: stub.op, report: m => said.push(m) });
  assert.deepStrictEqual([...s.scan()], [['a', 'op']]);
  s.scan();
  assert.strictEqual(said.filter(m => /a\.token/.test(m)).length, 1, said.join('\n'));
  assert.strictEqual(await s.read('a'), 'tok-from-op');
  stub.set({ [A]: { fail: DISMISSED } });
  s.drop('a', 'tok-from-op');
  await assert.rejects(s.read('a'), /承認されませんでした/);
});

test('O7: a .op file that others can change is refused', { skip: process.platform === 'win32' }, async () => {
  const stub = makeOpStub({ [A]: 'tok-a' });
  const dir = addOpFiles(makeTokenDir({}), { a: A });
  fs.chmodSync(path.join(dir, 'a.op'), 0o666);
  await assert.rejects(createTokenStore({ dir, op: stub.op }).read('a'), /writable by other users/);
  fs.chmodSync(path.join(dir, 'a.op'), 0o644);
  assert.strictEqual(await createTokenStore({ dir, op: stub.op }).read('a'), 'tok-a');
});

test('O8: a relative PATH entry is not searched for op', () => {
  const { findOp } = require('../lib/op');
  const dir = tmpdir();
  const exe = path.join(dir, process.platform === 'win32' ? 'op.exe' : 'op');
  fs.writeFileSync(exe, '', { mode: 0o755 });
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    assert.strictEqual(findOp({ PATH: ['.', '', path.join('..', path.basename(dir))].join(path.delimiter) }), null);
  } finally {
    process.chdir(cwd);
  }
  assert.strictEqual(findOp({ PATH: ['.', dir].join(path.delimiter) }), exe);
});

// AC-3
test('O9: proxy starts op once for many requests, and again after a 401', async t => {
  const bad = new Set();
  const up = await startUpstream(t, bad);
  const stub = makeOpStub({ [A]: 'tok-a1' });
  const p = await startProxy(t, { dir: addOpFiles(makeTokenDir({}), { a: A }), op: stub.op, upstream: up.url });
  for (let i = 0; i < 3; i++) assert.strictEqual((await p.post()).status, 200);
  assert.strictEqual(stub.calls().length, 1);
  bad.add('tok-a1');
  stub.set({ [A]: 'tok-a2' });
  assert.strictEqual((await p.post()).status, 401);
  assert.strictEqual((await p.post()).status, 200, 'the renewed token was not read');
  assert.strictEqual(stub.calls().length, 2);
  assert.strictEqual(up.seen.at(-1), 'tok-a2');
  const logs = p.logs.join('');
  assert.match(logs, /ALERT token-rejected org=a status=401 -> run: claude setup-token \(org a\) and update the 1Password item/);
  assert.doesNotMatch(logs, /tok-a[12]/);
});

test('O10: after a failed read, op is not started again for every request', async t => {
  const up = await startUpstream(t);
  const stub = makeOpStub({ [A]: { fail: DISMISSED }, [B]: 'tok-b' });
  const dir = addOpFiles(makeTokenDir({ a: 'tok-plain' }), { a: A, b: B });
  const p = await startProxy(t, { dir, op: stub.op, upstream: up.url, order: ['a', 'b'] });
  for (let i = 0; i < 3; i++) assert.strictEqual((await p.post()).headers.get('x-claude-org'), 'b');
  assert.strictEqual(stub.calls().filter(c => c.at(-1) === A).length, 1);
  assert.ok(!up.seen.includes('tok-plain'), 'the plaintext token was used');
  assert.match(p.logs.join(''), /skipping a: .*承認されませんでした/);
});

test('O10b: a token still rejected in 1Password does not start op for every request', async t => {
  const up = await startUpstream(t, new Set(['tok-dead']), new Set(['tok-b']));
  const stub = makeOpStub({ [A]: 'tok-dead', [B]: 'tok-b' });
  const p = await startProxy(t, { dir: addOpFiles(makeTokenDir({}), { a: A, b: B }), op: stub.op, upstream: up.url, order: ['a', 'b'] });
  for (let i = 0; i < 5; i++) assert.strictEqual((await p.post()).status, 429, `request ${i}`);
  assert.ok(stub.calls().filter(c => c.at(-1) === A).length <= 2, `op started ${stub.calls().length} times`);
  assert.strictEqual(up.seen.filter(s => s === 'tok-dead').length, 1, 'the rejected token was sent again');
  assert.match(p.logs.join(''), /skipping a: .*拒否されたトークンのまま/);
});

test('O10c: the wait after a failed read ends', async () => {
  const stub = makeOpStub({ [A]: { fail: DISMISSED } });
  const s = createTokenStore({ dir: addOpFiles(makeTokenDir({}), { a: A }), op: stub.op, retryMs: 1000 });
  await assert.rejects(s.read('a'));
  stub.set({ [A]: 'tok-a' });
  await assert.rejects(s.read('a'), /承認されませんでした/);
  assert.strictEqual(stub.calls().length, 1);
  await new Promise(r => setTimeout(r, 1100));
  assert.strictEqual(await s.read('a'), 'tok-a');
});

test('O10d: a limited org\'s 429 reaches claude when the remaining org cannot be read', async t => {
  const up = await startUpstream(t, new Set(), new Set(['tok-b']));
  const stub = makeOpStub({ [A]: { fail: DISMISSED }, [B]: 'tok-b' });
  const p = await startProxy(t, { dir: addOpFiles(makeTokenDir({}), { a: A, b: B }), op: stub.op, upstream: up.url, order: ['b', 'a'] });
  assert.strictEqual((await p.post()).status, 429);
  assert.match(p.logs.join(''), /ALERT no-org-available model=m reason=rate-limited status=429/);
});

test('O10e: a late 401 for an old token does not take out the org with its new one', async () => {
  const stub = makeOpStub({ [A]: 'tok-old' });
  const s = createTokenStore({ dir: addOpFiles(makeTokenDir({}), { a: A }), op: stub.op });
  await s.read('a');
  assert.strictEqual(s.drop('a', 'tok-old'), true);
  stub.set({ [A]: 'tok-new' });
  await s.read('a');
  assert.strictEqual(s.drop('a', 'tok-old'), false);
  assert.strictEqual(await s.read('a'), 'tok-new');
  assert.strictEqual(stub.calls().length, 2);
});

test('O6b: a broken link at <name>.op is an error, not a reason to use the plaintext', async t => {
  const dir = makeTokenDir({ a: 'tok-plain' });
  try {
    // A junction needs no admin rights on Windows.
    fs.symlinkSync(path.join(dir, 'gone'), path.join(dir, 'a.op'), 'junction');
  } catch (e) {
    t.skip(`cannot create a link here: ${e.code}`);
    return;
  }
  await assert.rejects(createTokenStore({ dir, op: makeOpStub({}).op }).read('a'), /cannot read reference file/);
});

test('O4b: CLAUDE_ORG_OP must be an absolute path', async () => {
  const dir = addOpFiles(makeTokenDir({}), { a: A });
  await assert.rejects(createTokenStore({ dir, op: 'no-such-op-relative' }).read('a'), /CLAUDE_ORG_OP.*絶対パス/);
});

// AC-1, AC-5, AC-8
test('O11: proxy launch reads every .op org first, claude gets no token', async t => {
  const up = await startUpstream(t);
  const stub = makeOpStub({ [A]: 'tok-a', [B]: 'tok-b' });
  // `claude auth status` runs too; what it was given is appended to a file.
  const seenByCheck = path.join(tmpdir(), 'check.json');
  const bin = makeClaudeStub(path.join(tmpdir(), 'bin'), `const env = JSON.stringify(process.env);
if (process.argv[2] === 'auth') require('fs').appendFileSync(${JSON.stringify(seenByCheck)}, env);
else console.log(env);`);
  const r = await runBinAsync(['proxy'], cliEnv(addOpFiles(makeTokenDir({}), { a: A, b: B }), stub, {
    PATH: bin + path.delimiter + process.env.PATH,
    CLAUDE_ORG_UPSTREAM: up.url,
    CLAUDE_ORG_UNSAFE_UPSTREAM: '1',
    OP_SERVICE_ACCOUNT_TOKEN: 'dummy-service',
    OP_SESSION_abc: 'dummy-session',
    OP_CONNECT_TOKEN: 'dummy-connect',
  }));
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /ANTHROPIC_BASE_URL/, 'claude was not started');
  assert.strictEqual(stub.calls().length, 2);
  assert.match(r.stderr, /1Password/);
  const check = fs.readFileSync(seenByCheck, 'utf8');
  assert.doesNotMatch(r.stdout + r.stderr + check, /tok-a|tok-b|dummy-service|dummy-session|dummy-connect/);
});

// AC-4
test('O12: a refused org is left out; proxy starts while 2 remain and exits 1 otherwise', async t => {
  const up = await startUpstream(t);
  const values = { [A]: { fail: DISMISSED }, [B]: 'tok-b', [C]: 'tok-c' };
  const extra = { CLAUDE_ORG_UPSTREAM: up.url, CLAUDE_ORG_UNSAFE_UPSTREAM: '1' };
  const stub3 = makeOpStub(values);
  const ok = await runBinAsync(['proxy'], cliEnv(addOpFiles(makeTokenDir({ a: 'tok-plain' }), { a: A, b: B, c: C }), stub3, extra));
  assert.strictEqual(ok.status, 0, ok.stderr);
  assert.match(ok.stderr, /skipping org a: .*承認されませんでした/);
  assert.match(ok.stderr, /\(order: b,c, strategy/);
  assert.strictEqual(ok.stderr.match(/平文のトークンが残っています/g).length, 1, ok.stderr);
  assert.strictEqual(JSON.parse(ok.stdout.match(/^state=(.*)$/m)[1]).org, 'b');
  assert.strictEqual(stub3.calls().length, 3, 'the refused org was asked for again');

  const two = addOpFiles(makeTokenDir({ a: 'tok-plain' }), { a: A, b: B });
  const ng = await runBinAsync(['proxy'], cliEnv(two, makeOpStub(values), extra));
  assert.strictEqual(ng.status, 1);
  assert.strictEqual(ng.stdout, '', 'claude was started');
  assert.match(ng.stderr, /承認されませんでした/);
  assert.match(ng.stderr, /2 つ以上必要/);
  assert.ok(!up.seen.includes('tok-plain'));
  assert.doesNotMatch(ok.stdout + ok.stderr + ng.stderr, /tok-b|tok-c|tok-plain/);
});

test('O12b: with too few orgs, proxy exits before asking 1Password', async () => {
  const stub = makeOpStub({ [A]: 'tok-a' });
  const r = await runBinAsync(['proxy'], cliEnv(addOpFiles(makeTokenDir({}), { a: A }), stub));
  assert.strictEqual(r.status, 1);
  assert.strictEqual(stub.calls().length, 0);
});

// AC-1, AC-5
test('O13: list, probe and status work with .op only, one op per org', async t => {
  const up = await startUpstream(t);
  const stub = makeOpStub({ [A]: 'tok-a' });
  const env = cliEnv(addOpFiles(makeTokenDir({}), { a: A }), stub, { CLAUDE_ORG_UPSTREAM: up.url });
  assert.strictEqual((await runBinAsync(['list'], env)).stdout.trim(), 'a');
  assert.strictEqual(stub.calls().length, 0, 'list must not ask for approval');
  const probe = await runBinAsync(['probe'], env);
  assert.strictEqual(probe.status, 0, probe.stderr);
  assert.deepStrictEqual(up.seen, ['tok-a']);
  const js = "console.log(JSON.stringify({ orgName: process.env.CLAUDE_CODE_OAUTH_TOKEN === 'tok-a' ? 'right' : 'other' }));";
  const bin = makeClaudeStub(path.join(tmpdir(), 'bin'), js);
  const status = await runBinAsync(['status'], { ...env, PATH: bin + path.delimiter + process.env.PATH });
  assert.match(status.stdout, /== a ==\r?\n\{"orgName":"right"\}/);
  assert.match(status.stdout, /status=allowed/);
  assert.strictEqual(stub.calls().length, 2, 'one for probe, one for status');
  assert.doesNotMatch(probe.stdout + probe.stderr + status.stdout + status.stderr, /tok-a/);
});

test('O14: probe and watch give up when the token cannot be read', { timeout: 30000 }, async () => {
  const stub = makeOpStub({ [A]: { fail: DISMISSED } });
  const env = cliEnv(addOpFiles(makeTokenDir({ a: 'tok-plain' }), { a: A }), stub);
  const rs = await Promise.all(['probe', 'watch'].map(cmd => runBinAsync([cmd], env)));
  for (const r of rs) {
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /承認されませんでした/);
  }
  assert.strictEqual(stub.calls().length, 2, 'watch asked for approval again');
});

// spawn() throws right away for these, with the arguments in its message.
test('O15: a reference spawn() refuses is not echoed', async () => {
  const stub = makeOpStub({});
  const s = createTokenStore({ dir: addOpFiles(makeTokenDir({}), { a: 'op://Private/sensitive-item/token\0' }), op: stub.op });
  await assert.rejects(s.read('a'), e => /op/.test(e.message) && !/Private|sensitive-item/.test(e.message));
  assert.strictEqual(stub.calls().length, 0);
});

// The response held back while the next org is read can die in the meantime.
test('O16: a response that breaks while the next org is read still ends the request', { timeout: 30000 }, async t => {
  // 200: over the limit by its headers only. A 401 received in full, its
  // connection closed since, must still reach claude.
  for (const [status, whole] of [[401, false], [200, false], [401, true]]) {
    const server = http.createServer((req, res) => {
      req.resume();
      res.writeHead(status, { 'content-length': whole ? '1' : '100', connection: 'close', 'anthropic-ratelimit-unified-5h-status': status === 200 ? 'rejected' : 'allowed' });
      res.write('{');
      if (whole) res.end();
      else setTimeout(() => res.destroy(), 100);
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());
    const p = await startProxy(t, {
      dir: addOpFiles(makeTokenDir({ a: 'tok-a' }), { b: B }), op: makeOpStub({ [B]: { hang: true } }).op,
      upstream: `http://127.0.0.1:${server.address().port}`, order: ['a', 'b'], timeoutMs: 1000,
    });
    const r = await p.post(AbortSignal.timeout(8000));
    const body = await r.text();
    assert.strictEqual(r.status, whole ? 401 : 503, `upstream ${status}`);
    if (whole) assert.strictEqual(body, '{');
    else assert.match(p.logs.join(''), /ALERT no-org-available model=m reason=unreachable status=503/);
  }
});
