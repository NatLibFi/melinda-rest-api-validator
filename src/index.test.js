import assert from 'node:assert';
import {after, before, describe, it} from 'node:test';
import {spawn} from 'node:child_process';
import net from 'node:net';
import path from 'node:path';

// Intentionally untested wiring: that `startApp(config)` is called with the
// loaded module-level config. Verifying this requires a module mock or a src
// refactor (no seam exists for src/index.js); the signal and rejection paths
// below prove the handler registration and the run() -> startApp() wiring
// actually execute.

const INDEX_PATH = path.join(import.meta.dirname, 'index.js');

// RECORD_TYPE + SRU_URL are mandatory for importing src/config.js.
const BASE_ENV = {RECORD_TYPE: 'bib', SRU_URL: 'http://sru.test'};

// Runs src/index.js in a subprocess and resolves with its exit code and
// combined output. Optionally kills the child after a delay so signal
// handlers can be exercised while the app loop is pending. When readyGate
// is given, the signal is sent as soon as the gate resolves (the fixed
// delay remains as a fallback), so the signal cannot land before the
// child's own handlers are registered.
const runIndex = (env, {signalAfterMs = null, signal = null, nodeArgs = [], readyGate = null} = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...nodeArgs, INDEX_PATH], {env: {...process.env, ...env}});
    let output = '';
    child.stdout.on('data', (chunk) => {output += chunk;});
    child.stderr.on('data', (chunk) => {output += chunk;});
    if (signalAfterMs) {
      const timer = setTimeout(() => child.kill(signal), signalAfterMs);
      timer.unref();
      if (readyGate) {
        readyGate.then(() => child.kill(signal)).catch(() => {});
      }
    }
    // Hard-kill safety net: no test may ever orphan a child. Unref'd so it
    // cannot itself keep the process alive; cleared when the child exits.
    const killTimer = setTimeout(() => child.kill('SIGKILL'), 20000);
    killTimer.unref();
    child.on('exit', (exitCode) => {
      clearTimeout(killTimer);
      // Belt-and-braces: kill once more in case the child lingered.
      child.kill('SIGKILL');
      resolve({exitCode, output});
    });
    child.on('error', reject);
  });

describe('index (subprocess: process entry wiring)', () => {
  // A dumb TCP socket that accepts but never answers, standing in for
  // MongoDB. It cannot be mocked: src/index.js can only be exercised in a
  // spawned subprocess (module-level run(), env read at import), and a
  // separate process gives us no injection point (house rule: no
  // mock.module). The child's mongoFactory connect hangs on this socket,
  // keeping the app alive so the signal handlers can be exercised.
  let socketServer;
  let mongoUri;
  const liveSockets = new Set();

  // Resolves on the next socket the child opens. The child only connects to
  // the fake mongo after config loads and the app starts, so this proves its
  // signal handlers are registered before a test sends the signal.
  const nextConnection = () =>
    new Promise((resolve) => {
      socketServer.once('connection', resolve);
    });

  before(async () => {
    socketServer = net.createServer();
    socketServer.on('connection', (socket) => {
      liveSockets.add(socket);
      socket.on('close', () => liveSockets.delete(socket));
    });
    await new Promise((resolve) => socketServer.listen(0, '127.0.0.1', resolve));
    mongoUri = `mongodb://127.0.0.1:${socketServer.address().port}/db`;
  });
  after(() => new Promise((resolve) => {
    // A child killed mid-handshake leaves a half-open server socket behind
    // (it never sees EOF), which server.close() would wait on forever.
    for (const socket of liveSockets) {
      socket.destroy();
    }
    socketServer.close(resolve);
  }));

  it('exits with code 1 and logs the signal on SIGTERM', async () => {
    const ready = nextConnection();
    const {exitCode, output} = await runIndex({...BASE_ENV, MONGO_URI: mongoUri},
      {signalAfterMs: 3000, signal: 'SIGTERM', readyGate: ready});
    assert.strictEqual(exitCode, 1);
    assert.ok(output.includes('Received SIGTERM'), `output was:\n${output}`);
  });

  it('exits with code 1 and logs the signal on SIGINT', async () => {
    const ready = nextConnection();
    const {exitCode, output} = await runIndex({...BASE_ENV, MONGO_URI: mongoUri},
      {signalAfterMs: 3000, signal: 'SIGINT', readyGate: ready});
    assert.strictEqual(exitCode, 1);
    assert.ok(output.includes('Received SIGINT'), `output was:\n${output}`);
  });

  it('exits with code 1 when startApp rejects (unhandled rejection path)', async () => {
    // Connection-refused on 127.0.0.1:1 is immediate; the explicit short
    // serverSelectionTimeoutMS makes the failure deterministic anyway.
    const {exitCode, output} = await runIndex(
      {...BASE_ENV, MONGO_URI: 'mongodb://127.0.0.1:1/db?serverSelectionTimeoutMS=2000'});
    assert.strictEqual(exitCode, 1);
    assert.ok(output.includes('MongoServerSelectionError: connect ECONNREFUSED 127.0.0.1:1'),
      `output was:\n${output}`);
  });

  it('exits with code 1 and logs the stack on an uncaught exception', async () => {
    // A --import data-URL module throws after a delay: the handler registered
    // in index.js is in place by then (the app loop is pending on the dumb
    // mongo socket), so the uncaughtException handler logs the stack and
    // exits with code 1.
    const dataUrl = `data:text/javascript,setTimeout(() => { throw new Error('Simulated uncaught exception'); }, 3000);`;
    const {exitCode, output} = await runIndex({...BASE_ENV, MONGO_URI: mongoUri},
      {nodeArgs: ['--import', dataUrl]});
    assert.strictEqual(exitCode, 1);
    assert.ok(output.includes('Simulated uncaught exception'), `output was:\n${output}`);
  });
});
