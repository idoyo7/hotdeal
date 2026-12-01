import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

import { getConfig } from '../dist/config.js';
import { closeSharedBrowser, fetchLatestPosts } from '../dist/monitor.js';

// HOTDEAL_TEST_BROWSER_PATH must point to full Chromium, not chrome-headless-shell.
// HOTDEAL_TEST_XVFB_PATH points to Xvfb. Every fixture URL is loopback-only.
test('native CDP browser keeps its profile and existing tabs across monitor attachments', {
  skip: process.env.HOTDEAL_TEST_BROWSER_PATH && process.env.HOTDEAL_TEST_XVFB_PATH
    ? false : 'set HOTDEAL_TEST_BROWSER_PATH and HOTDEAL_TEST_XVFB_PATH for the headed native Chrome test',
  timeout: 30_000,
}, async () => {
  const profile = await mkdtemp(join(tmpdir(), 'hotdeal-native-browser-'));
  const requests = [];
  let observer;
  let fixtureError;
  let popupCount = 0;
  let origin;
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store');
    if (url.pathname === '/gate.js') {
      // Open a fixture popup with a user gesture while navigation waits on this script.
      // Native Chrome keeps its ordinary popup blocker, so an unprompted window.open is insufficient.
      (async () => {
        const context = observer.contexts()[0];
        const page = context.pages().find((candidate) => candidate.url().startsWith(`${origin}/hotdeal`));
        assert.ok(page);
        const popup = context.waitForEvent('page');
        const session = await context.newCDPSession(page);
        await session.send('Runtime.evaluate', { expression: 'window.open("/popup")', userGesture: true });
        await popup;
        await session.detach();
        popupCount++;
      })().catch((error) => { fixtureError = error; }).finally(() => response.end(''));
      return;
    }
    if (url.pathname === '/popup') {
      response.end('<!doctype html><html><body>fixture popup</body></html>');
      return;
    }
    if (url.pathname === '/preserved') {
      response.end('<!doctype html><html><head><title>existing native tab</title></head><body>keep this tab</body></html>');
      return;
    }
    if (url.pathname !== '/hotdeal') {
      response.writeHead(404);
      response.end();
      return;
    }
    const phase = url.searchParams.get('phase');
    requests.push({ phase, cookie: request.headers.cookie ?? '', userAgent: request.headers['user-agent'] });
    response.end(`<!doctype html><html><body>
      <a id="post" href="https://www.fmkorea.com/9400001">native fixture</a>
      <script>
        document.querySelector('#post').textContent += ' state=' + localStorage.getItem('visitor');
        localStorage.setItem('visitor', 'retained');
      </script>
      ${phase === 'popup' ? '<script src="/gate.js"></script>' : ''}
      </body></html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;

  const display = spawn(process.env.HOTDEAL_TEST_XVFB_PATH, ['-displayfd', '1', '-screen', '0', '1280x900x24', '-nolisten', 'tcp'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let chrome;
  const stop = async (child) => {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
  };
  try {
    const displayNumber = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Xvfb did not report a display')), 5000);
      let output = '';
      display.stdout.on('data', (chunk) => {
        output += chunk;
        if (output.includes('\n')) {
          clearTimeout(timer);
          resolve(output.trim());
        }
      });
      display.once('error', (error) => { clearTimeout(timer); reject(error); });
      display.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Xvfb exited with ${code}`)); });
    });
    const portReservation = createSocketServer();
    await new Promise((resolve) => portReservation.listen(0, '127.0.0.1', resolve));
    const port = portReservation.address().port;
    await new Promise((resolve) => portReservation.close(resolve));
    const endpoint = `http://127.0.0.1:${port}`;
    // Port 0 and --enable-automation both change navigator.webdriver; use neither.
    chrome = spawn(process.env.HOTDEAL_TEST_BROWSER_PATH, [
      '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check',
      '--disable-background-networking', '--disable-component-update',
      '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`, 'about:blank',
    ], { env: { ...process.env, DISPLAY: `:${displayNumber}` }, stdio: ['ignore', 'ignore', 'pipe'] });
    let chromeError;
    chrome.once('error', (error) => { chromeError = error; });
    let ready = false;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (chromeError) throw chromeError;
      if (chrome.exitCode !== null) throw new Error(`native Chrome exited with ${chrome.exitCode}`);
      try {
        if ((await fetch(`${endpoint}/json/version`)).ok) { ready = true; break; }
      } catch { /* Chrome has not opened the debugging socket yet. */ }
      await delay(50);
    }
    assert.ok(ready, 'native Chrome must expose its CDP endpoint');
    observer = await chromium.connectOverCDP(endpoint, { noDefaults: true });
    const context = observer.contexts()[0];
    const preserved = context.pages()[0];
    await preserved.goto(`${origin}/preserved`);
    const native = await preserved.evaluate(() => {
      localStorage.setItem('visitor', 'seed');
      document.cookie = 'visitor=native-profile; Path=/; SameSite=Lax';
      window.fixtureMarker = 'preserved';
      return { userAgent: navigator.userAgent, webdriver: navigator.webdriver };
    });
    assert.equal(native.webdriver, false, 'Chrome must be launched without automation mode');
    const config = {
      ...getConfig(),
      playwrightCdpEndpoint: endpoint,
      playwrightWsEndpoint: undefined,
      // Deliberate conflicts: native mode must retain the external browser's own profile.
      playwrightMobile: true,
      userAgent: 'must-not-override-native-browser',
      playwrightHeadless: true,
      playwrightPersistCookies: true,
      playwrightBlockResources: false,
      crawlMode: 'playwright',
      playwrightNavigationTimeoutMs: 5000,
      playwrightWaitAfterLoadMs: 0,
      playwrightChallengeWaitMs: 0,
      boardMirrorFallback: false,
      ddosCheckCandidate: false,
      abortOnBlock: true,
      maxPagesPerPoll: 1,
      maxItemsPerPoll: 5,
      requestDelayMs: 0,
      requestDelayJitterMs: 0,
      postSelector: undefined,
      linkSelector: undefined,
      titleSelector: undefined,
    };
    const poll = async (phase, overrides = {}) => {
      const boardUrl = `${origin}/hotdeal?phase=${phase}`;
      return fetchLatestPosts({ ...config, ...overrides, boardUrl, boardUrls: [boardUrl] });
    };
    const assertOnlyPreservedTab = async (message) => {
      // The monitor and observer have separate CDP connections. Confirm target closure
      // at Chrome as well as waiting for the observer's asynchronous target events.
      const deadline = Date.now() + 1000;
      let targetUrls;
      while (Date.now() < deadline) {
        const targets = await (await fetch(`${endpoint}/json/list`, { signal: AbortSignal.timeout(500) })).json();
        targetUrls = targets.filter((target) => target.type === 'page').map((target) => target.url);
        const pages = context.pages();
        if (pages.length === 1 && pages[0] === preserved &&
            targetUrls.length === 1 && targetUrls[0] === preserved.url()) return;
        await delay(10);
      }
      assert.deepEqual(targetUrls, [preserved.url()], message);
      assert.deepEqual(context.pages(), [preserved], message);
    };
    const first = await poll('first');
    assert.equal(first.posts.length, 1);
    assert.ok(first.posts[0].title.includes('state=seed'), 'monitor must use native origin storage');
    await assertOnlyPreservedTab('existing tab must remain while attempt tab closes');
    assert.equal(await preserved.evaluate(() => window.fixtureMarker), 'preserved');
    assert.equal(await preserved.evaluate(() => navigator.webdriver), false, 'attachment must retain native browser behavior');

    const popup = await poll('popup');
    assert.equal(popup.posts.length, 1);
    assert.ifError(fixtureError);
    assert.equal(popupCount, 1, 'fixture must actually open its native popup');
    await assertOnlyPreservedTab('attempt popup closes without closing the existing tab');

    // Keep a real native tab alive while its content() RPC is deliberately stalled.
    // A deadline must close that owned target before disconnecting from external Chrome.
    await closeSharedBrowser();
    const connectOverCDP = chromium.connectOverCDP;
    let stalledReads = 0;
    chromium.connectOverCDP = async (...args) => {
      const attached = await connectOverCDP.apply(chromium, args);
      const nativeContext = attached.contexts()[0];
      const newPage = nativeContext.newPage.bind(nativeContext);
      nativeContext.newPage = async () => {
        const page = await newPage();
        page.content = () => {
          stalledReads++;
          return new Promise(() => {});
        };
        return page;
      };
      return attached;
    };
    try {
      await assert.rejects(poll('deadline', { playwrightNavigationTimeoutMs: 500 }), /Browser deadline exceeded/);
    } finally {
      chromium.connectOverCDP = connectOverCDP;
    }
    assert.equal(stalledReads, 1, 'test must reach the deliberately pending native content read');
    await assertOnlyPreservedTab('deadline must close the attempt target while preserving the existing tab');

    await closeSharedBrowser();
    assert.equal(chrome.exitCode, null, 'disconnect must leave independently launched Chrome alive');
    assert.ok((await fetch(`${endpoint}/json/version`)).ok);
    assert.equal(preserved.isClosed(), false);
    const attachedAgain = await poll('reattach');
    assert.equal(attachedAgain.posts.length, 1);
    assert.ok(attachedAgain.posts[0].title.includes('state=retained'));
    await assertOnlyPreservedTab('reattached attempt must close its own tab');
    for (const request of requests) {
      assert.equal(request.userAgent, native.userAgent);
      assert.match(request.cookie, /visitor=native-profile/);
    }
    assert.equal(observer.contexts().length, 1, 'monitor must use the default context');
  } finally {
    await closeSharedBrowser();
    await observer?.close();
    await stop(chrome);
    await stop(display);
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(profile, { recursive: true, force: true });
  }
});
