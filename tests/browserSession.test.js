import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { chromium } from 'playwright-core';

import { getConfig } from '../dist/config.js';
import { AntiBotBlockedError, __testing, fetchLatestPosts } from '../dist/monitor.js';

// Opt in with HOTDEAL_TEST_BROWSER_PATH=/path/to/chromium node --test tests/browserSession.test.js.
// The fixture never navigates to FMKorea; its post URLs are only parsed as links.
test('real browser preserves anonymous session state across polls and block responses', {
  skip: process.env.HOTDEAL_TEST_BROWSER_PATH ? false : 'set HOTDEAL_TEST_BROWSER_PATH to run the local Chromium integration test',
  timeout: 30_000,
}, async () => {
  const reports = [];
  const navigations = [];
  let assetRequests = 0;
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/asset.js') {
      assetRequests++;
      response.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'public, max-age=3600' });
      response.end('window.fixtureAssetLoaded = true;');
      return;
    }
    if (url.pathname === '/report') {
      reports.push(JSON.parse(url.searchParams.get('state')));
      response.writeHead(204);
      response.end();
      return;
    }
    if (url.pathname === '/popup') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><html><body>fixture popup</body></html>');
      return;
    }
    if (url.pathname !== '/hotdeal') {
      response.writeHead(404);
      response.end();
      return;
    }
    const phase = url.searchParams.get('phase');
    navigations.push({ phase, cookie: request.headers.cookie ?? '', userAgent: request.headers['user-agent'] });
    const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' };
    if (phase === 'seed') headers['Set-Cookie'] = 'visitor=seed; Path=/; SameSite=Lax';
    if (phase === 'block') headers['Set-Cookie'] = 'visitor=blocked-update; Path=/; SameSite=Lax';
    if (phase === 'delete') headers['Set-Cookie'] = 'visitor=; Path=/; Max-Age=0; SameSite=Lax';
    response.writeHead(phase === 'block' ? 429 : 200, headers);
    response.end(`<!doctype html><html><head><script src="/asset.js"></script></head><body>
      ${phase === 'block' ? '에펨코리아 보안 시스템' : '<a href="https://www.fmkorea.com/9300001">로컬 테스트 특가</a>'}
      <script>
        (async () => {
          const phase = ${JSON.stringify(phase)};
          if (phase === 'popup') window.open('/popup');
          if (phase === 'seed') localStorage.setItem('visitor', 'local-state');
          const db = await new Promise((resolve, reject) => {
            const request = indexedDB.open('fixture', 1);
            request.onupgradeneeded = () => request.result.createObjectStore('state');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          if (phase === 'seed') await new Promise((resolve, reject) => {
            const tx = db.transaction('state', 'readwrite');
            tx.objectStore('state').put('indexed-state', 'visitor');
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
          });
          const indexed = await new Promise((resolve, reject) => {
            const request = db.transaction('state').objectStore('state').get('visitor');
            request.onsuccess = () => resolve(request.result ?? null);
            request.onerror = () => reject(request.error);
          });
          db.close();
          const state = { phase, local: localStorage.getItem('visitor'), indexed,
            cookie: document.cookie, asset: window.fixtureAssetLoaded === true };
          await fetch('/report?state=' + encodeURIComponent(JSON.stringify(state)));
          window.fixtureReady = true;
        })().catch(error => { window.fixtureError = String(error); });
      </script></body></html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.HOTDEAL_TEST_BROWSER_PATH, headless: true });
    // The production reader can run before asynchronous fixture IndexedDB work finishes.
    // Wait for the fixture's explicit completion signal, rather than sleeping for a fixed duration.
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (options) => {
      const context = await newContext(options);
      const newPage = context.newPage.bind(context);
      context.newPage = async () => {
        const page = await newPage();
        const content = page.content.bind(page);
        page.content = async () => {
          await page.waitForFunction(() => window.fixtureReady || window.fixtureError, undefined, { timeout: 5000 });
          assert.equal(await page.evaluate(() => window.fixtureError), undefined);
          return content();
        };
        return page;
      };
      return context;
    };
    const config = {
      ...getConfig(),
      crawlMode: 'playwright',
      playwrightMobile: true,
      playwrightPersistCookies: true,
      playwrightBlockResources: false,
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
    __testing.installBrowser(browser, config);
    let session;
    for (const phase of ['seed', 'check', 'block', 'delete', 'final', 'popup']) {
      const boardUrl = `${origin}/hotdeal?phase=${phase}`;
      const attempt = () => fetchLatestPosts({ ...config, boardUrl, boardUrls: [boardUrl] });
      if (phase === 'block') await assert.rejects(attempt, AntiBotBlockedError);
      else assert.equal((await attempt()).posts.length, 1);
      assert.equal(browser.contexts().length, 1);
      session ??= browser.contexts()[0];
      assert.equal(browser.contexts()[0], session);
      assert.equal(session.pages().length, 0, `completed ${phase} tab should be closed`);
    }
    assert.equal(assetRequests, 1, 'cacheable resource should survive tab closure and successive polls');
    assert.match(navigations.find((row) => row.phase === 'delete').cookie, /visitor=blocked-update/);
    assert.equal(navigations.find((row) => row.phase === 'final').cookie, '', 'deleted cookie must not be restored');
    for (const report of reports) {
      assert.equal(report.local, 'local-state');
      assert.equal(report.indexed, 'indexed-state');
      assert.equal(report.asset, true);
    }
    for (const navigation of navigations) {
      assert.ok(navigation.userAgent.includes(`Chrome/${browser.version()} Mobile`));
    }

    // An isolated request gets neither the reusable context's cookie nor its origin storage.
    for (const phase of ['isolated-a', 'isolated-b']) {
      const boardUrl = `${origin}/hotdeal?phase=${phase}`;
      assert.equal((await fetchLatestPosts({
        ...config, boardUrl, boardUrls: [boardUrl], playwrightPersistCookies: false,
      })).posts.length, 1);
      assert.deepEqual(browser.contexts(), [session], 'temporary contexts should be closed');
      const report = reports.find((row) => row.phase === phase);
      assert.equal(report.local, null);
      assert.equal(report.indexed, null);
      assert.equal(report.cookie, '');
    }
  } finally {
    __testing.resetBrowser();
    await browser?.close();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
