import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const launcher = new URL('../scripts/run-browser-monitor.sh', import.meta.url).pathname;
const run = async (extraEnv, code, args = [], onOutput) => {
  const dir = await mkdtemp(join(tmpdir(), 'hotdeal-launcher-test-'));
  const pids = join(dir, 'pids');
  const background = '#!/bin/bash\nprintf "%s\\n" "$$" >> "$TEST_CHILD_PIDS"\n';
  await writeFile(join(dir, 'Xvfb'), `${background}printf '117\\n' >&3\nexec sleep "\${TEST_DISPLAY_SECONDS:-1000}"\n`, { mode: 0o755 });
  await writeFile(join(dir, 'chromium'), `${background}exec sleep "\${TEST_BROWSER_SECONDS:-1000}"\n`, { mode: 0o755 });
  // The readiness probe is isolated from external ports and the real browser.
  await writeFile(join(dir, 'node'), '#!/bin/bash\ncat >/dev/null\nexit "${TEST_READINESS_STATUS:-0}"\n', { mode: 0o755 });
  const child = spawn('bash', [launcher, process.execPath, '-e', code, ...args], {
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      PLAYWRIGHT_NATIVE_BROWSER: 'true',
      PLAYWRIGHT_EXECUTABLE_PATH: join(dir, 'chromium'),
      PLAYWRIGHT_CDP_ENDPOINT: '',
      PLAYWRIGHT_WS_ENDPOINT: '',
      PLAYWRIGHT_SHUTDOWN_GRACE_SECONDS: '75',
      CRAWL_MODE: 'playwright',
      TEST_CHILD_PIDS: pids,
      ...extraEnv,
    },
  });
  let output = '';
  let errors = '';
  child.stdout.on('data', (data) => {
    output += data;
    onOutput?.(child, output);
  });
  child.stderr.on('data', (data) => { errors += data; });
  const timeout = setTimeout(() => child.kill('SIGTERM'), 10_000);
  try {
    const [status] = await once(child, 'close');
    const childPids = await readFile(pids, 'utf8').then((s) => s.trim().split('\n').map(Number), () => []);
    for (const pid of childPids) {
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `child ${pid} should be stopped`);
    }
    return { status, output, errors, childPids };
  } finally {
    clearTimeout(timeout);
    await rm(dir, { recursive: true, force: true });
  }
};

test('browser launcher forwards arguments and native CDP settings, and cleans up on normal app exit', async () => {
  const result = await run({}, 'console.log(JSON.stringify({ args: process.argv.slice(1), cdp: process.env.PLAYWRIGHT_CDP_ENDPOINT, mobile: process.env.PLAYWRIGHT_MOBILE, display: process.env.DISPLAY }));', ['space arg', '--flag']);
  assert.equal(result.status, 0, result.errors);
  assert.deepEqual(JSON.parse(result.output), {
    args: ['space arg', '--flag'], cdp: 'http://127.0.0.1:9222', mobile: 'false', display: ':117',
  });
  assert.equal(result.childPids.length, 2);
});

test('browser launcher propagates application failures', async () => {
  const result = await run({}, 'process.exit(7)');
  assert.equal(result.status, 7, result.errors);
});

test('browser launcher stops the monitor when Chromium exits', async () => {
  const result = await run({ TEST_BROWSER_SECONDS: '0.3' }, 'setInterval(() => {}, 1000)');
  assert.equal(result.status, 1, result.errors);
  assert.match(result.errors, /Browser or display exited/);
});

test('browser launcher stops the monitor when the X display exits', async () => {
  const result = await run({ TEST_DISPLAY_SECONDS: '0.4' }, 'setInterval(() => {}, 1000)');
  assert.equal(result.status, 1, result.errors);
  assert.match(result.errors, /Browser or display exited/);
});

test('browser launcher fails before starting the app when CDP readiness fails', async () => {
  const result = await run({ TEST_READINESS_STATUS: '1' }, 'console.log("app started")');
  assert.equal(result.status, 1, result.errors);
  assert.equal(result.output, '');
});

test('browser launcher terminates its children on SIGTERM', async () => {
  const result = await run({}, 'console.log("ready"); setInterval(() => {}, 1000)', [], (child, output) => {
    if (output.includes('ready')) child.kill('SIGTERM');
  });
  assert.equal(result.status, 143, result.errors);
});

test('browser launcher keeps Chromium and X alive while the app drains for longer than five seconds', async () => {
  const result = await run({}, `
    const fs = require('node:fs');
    const timer = setInterval(() => {}, 1000);
    process.on('SIGTERM', () => {
      setTimeout(() => {
        const pids = fs.readFileSync(process.env.TEST_CHILD_PIDS, 'utf8').trim().split('\\n').map(Number);
        for (const pid of pids) process.kill(pid, 0);
        console.log('drained with browser and display alive');
        clearInterval(timer);
      }, 6000);
    });
    console.log('ready');
  `, [], (child, output) => {
    if (output.trim() === 'ready') child.kill('SIGTERM');
  });
  assert.equal(result.status, 143, result.errors);
  assert.match(result.output, /drained with browser and display alive/);
});

test('browser launcher bounds app shutdown using the configured grace period', async () => {
  const started = Date.now();
  const result = await run({ PLAYWRIGHT_SHUTDOWN_GRACE_SECONDS: '1' }, `
    require('node:fs').appendFileSync(process.env.TEST_CHILD_PIDS, process.pid + '\\n');
    process.on('SIGTERM', () => {});
    console.log('ready');
    setInterval(() => {}, 1000);
  `, [], (child, output) => {
    if (output.trim() === 'ready') child.kill('SIGTERM');
  });
  assert.equal(result.status, 143, result.errors);
  assert.ok(Date.now() - started >= 1000);
  assert.ok(Date.now() - started < 8000, 'shutdown should finish within the test timeout');
});

test('browser launcher directly executes the app for disabled, HTTP, and explicit remote browser modes', async () => {
  for (const env of [
    { PLAYWRIGHT_NATIVE_BROWSER: 'false' },
    { CRAWL_MODE: 'http' },
    { PLAYWRIGHT_CDP_ENDPOINT: 'http://remote-browser:9222' },
    { PLAYWRIGHT_WS_ENDPOINT: 'ws://remote-browser' },
  ]) {
    const result = await run(env, 'console.log("direct")');
    assert.equal(result.status, 0, result.errors);
    assert.equal(result.output.trim(), 'direct');
    assert.deepEqual(result.childPids, []);
  }
});
