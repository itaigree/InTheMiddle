// A browser with no debugger on its service workers, for tests about one version
// of the worker making way for the next. Playwright attaches to every worker, and
// Chromium never stops a worker that is being debugged: the old version may stay
// when it should go, which doesn't happen on anyone's phone. This one is started
// by hand and talks to its pages only.

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts `executablePath` (Chromium). Its pages have the few Playwright methods the tests here use. */
export async function launchPlainBrowser(executablePath) {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'plain-browser-'));
  const child = spawn(
    executablePath,
    [
      '--headless',
      '--no-sandbox',
      '--no-first-run',
      '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', // the test's own server only
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--window-size=1000,800',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const exited = new Promise((resolve) => child.once('exit', resolve));
  const close = async () => {
    child.kill();
    await exited;
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  };
  const port = await new Promise((resolve, reject) => {
    let output = '';
    child.stderr.on('data', (chunk) => {
      output += chunk;
      const listening = output.match(/ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (listening) resolve(listening[1]);
    });
    child.once('error', reject);
    child.once('exit', () => reject(new Error(`the browser didn't start: ${output}`)));
  });

  /** A new page on its way to `url` (`waitForLoad` waits for it). */
  async function open(url) {
    const target = await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })).json();
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = () => reject(new Error('no connection to the page'));
    });
    const waiting = new Map();
    let lastId = 0;
    socket.onmessage = ({ data }) => {
      const { id, result, error } = JSON.parse(data);
      waiting.get(id)?.(error ? { exceptionDetails: error } : result);
      waiting.delete(id);
    };
    const evaluate = async (fn, arg) => {
      const id = ++lastId;
      const { result, exceptionDetails } = await new Promise((resolve) => {
        waiting.set(id, resolve);
        const expression = `(${fn})(${JSON.stringify(arg) ?? ''})`;
        socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
      });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.message || exceptionDetails.text);
      return result.value;
    };
    const waitForFunction = async (fn, timeout = 20000) => {
      const end = Date.now() + timeout;
      // (Asked while the page moves to its address, it can fail: then ask again.)
      while (!(await evaluate(fn).catch(() => false))) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${fn}`);
        await sleep(50);
      }
    };
    // (Until it gets to its address it is a blank page, which counts as loaded too.)
    const waitForLoad = () => waitForFunction(() => location.href !== 'about:blank' && document.readyState === 'complete');
    return { evaluate, waitForFunction, waitForLoad, waitForTimeout: sleep };
  }

  return { open, close };
}
