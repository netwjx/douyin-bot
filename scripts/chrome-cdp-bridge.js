#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const ACTIVE_PORT_FILE =
  process.env.CHROME_DEVTOOLS_ACTIVE_PORT ||
  path.join(os.homedir(), 'Library/Application Support/Google/Chrome/DevToolsActivePort');
const SOCKET_PATH =
  process.env.CDP_BRIDGE_SOCKET_PATH ||
  path.join(__dirname, 'chrome-cdp-bridge.sock');
const LOCK_PATH =
  process.env.CDP_BRIDGE_LOCK_PATH ||
  path.join(__dirname, 'chrome-cdp-bridge.lock');
const LOG_PATH =
  process.env.CDP_BRIDGE_LOG_PATH ||
  path.join(__dirname, 'chrome-cdp-bridge.log');
const RETRY_MS = Number(process.env.CDP_BRIDGE_RETRY_MS || 3000);
const SOCKET_CONNECT_TIMEOUT_MS = Number(process.env.CDP_SOCKET_CONNECT_TIMEOUT_MS || 15000);
const SOCKET_CONNECT_RETRY_MS = Number(process.env.CDP_SOCKET_CONNECT_RETRY_MS || 200);
const COMMAND_TIMEOUT_MS = Number(process.env.CDP_COMMAND_TIMEOUT_MS || 10000);

let shuttingDown = false;
let connectPromise = null;
let sharedSocket = null;
let sharedBuffer = '';
let nextCommandId = 1;

const pendingCommands = new Map();
const eventListeners = new Set();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isValidObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function maybeStartBridgeProcess() {
  if (fs.existsSync(LOCK_PATH)) {
    return;
  }

  let logFd;

  try {
    logFd = fs.openSync(LOG_PATH, 'a');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to open bridge log file: ${LOG_PATH}. ${message}`);
  }

  const child = spawn(process.execPath, [__filename], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: process.env,
  });

  fs.closeSync(logFd);
  child.unref();
}

function connectDomainSocket(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);

    const onConnect = () => {
      cleanup();
      resolve(socket);
    };

    const onError = (err) => {
      cleanup();
      socket.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    function cleanup() {
      socket.removeListener('connect', onConnect);
      socket.removeListener('error', onError);
    }

    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

function parseClientMessages(chunkText, onMessage) {
  sharedBuffer += chunkText;

  while (true) {
    const newlineIndex = sharedBuffer.indexOf('\n');
    if (newlineIndex === -1) {
      break;
    }

    const frame = sharedBuffer.slice(0, newlineIndex).trim();
    sharedBuffer = sharedBuffer.slice(newlineIndex + 1);

    if (!frame) {
      continue;
    }

    let msg;
    try {
      msg = JSON.parse(frame);
    } catch {
      continue;
    }

    onMessage(msg);
  }
}

function rejectPendingCommands(err) {
  for (const [id, pending] of pendingCommands) {
    clearTimeout(pending.timer);
    pendingCommands.delete(id);
    pending.reject(err);
  }
}

function attachSharedSocketHandlers(socket) {
  sharedBuffer = '';

  socket.on('data', (chunk) => {
    parseClientMessages(chunk.toString('utf8'), (msg) => {
      if (!msg || typeof msg !== 'object') {
        return;
      }

      if (msg.id !== undefined && msg.id !== null) {
        const pending = pendingCommands.get(msg.id);
        if (!pending) {
          return;
        }

        clearTimeout(pending.timer);
        pendingCommands.delete(msg.id);
        if (msg.error) {
          pending.reject(
            new Error(`CDP ${pending.method} failed: ${msg.error.message || JSON.stringify(msg.error)}`)
          );
          return;
        }

        pending.resolve(msg.result);
        return;
      }

      for (const listener of eventListeners) {
        try {
          listener(msg);
        } catch (err) {
          console.error('[cdp-bridge] Event listener error:', err);
        }
      }
    });
  });

  const onSocketDown = () => {
    if (sharedSocket === socket) {
      sharedSocket = null;
    }

    const error = new Error('CDP domain socket connection closed.');
    rejectPendingCommands(error);
  };

  socket.on('close', onSocketDown);
  socket.on('error', onSocketDown);
}

async function ensureBridgeSocket() {
  if (sharedSocket && !sharedSocket.destroyed) {
    return sharedSocket;
  }

  if (connectPromise) {
    return connectPromise;
  }

  connectPromise = (async () => {
    maybeStartBridgeProcess();

    const startedAt = Date.now();
    let lastError = null;

    while (Date.now() - startedAt < SOCKET_CONNECT_TIMEOUT_MS) {
      try {
        const socket = await connectDomainSocket(SOCKET_PATH);
        sharedSocket = socket;
        attachSharedSocketHandlers(socket);
        return socket;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));

        if (!fs.existsSync(LOCK_PATH)) {
          maybeStartBridgeProcess();
        }

        await sleep(SOCKET_CONNECT_RETRY_MS);
      }
    }

    throw new Error(
      `Timed out connecting to CDP bridge socket: ${SOCKET_PATH}. Last error: ${
        lastError ? lastError.message : 'unknown'
      }`
    );
  })();

  try {
    return await connectPromise;
  } finally {
    connectPromise = null;
  }
}

async function sendCommand(method, params = {}, options = {}) {
  if (typeof method !== 'string' || method.trim() === '') {
    throw new Error('sendCommand requires a non-empty method string.');
  }

  if (!isValidObject(params)) {
    throw new Error('sendCommand params must be an object.');
  }
  if (!isValidObject(options)) {
    throw new Error('sendCommand options must be an object.');
  }

  const sessionId = options.sessionId;
  if (sessionId !== undefined && (typeof sessionId !== 'string' || sessionId.trim() === '')) {
    throw new Error('sendCommand options.sessionId must be a non-empty string when provided.');
  }

  const socket = await ensureBridgeSocket();
  const id = nextCommandId;
  nextCommandId += 1;

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCommands.delete(id);
      reject(new Error(`CDP command timeout: ${method}`));
    }, COMMAND_TIMEOUT_MS);

    pendingCommands.set(id, { resolve, reject, timer, method });

    const payloadObj = { id, method, params };
    if (sessionId) {
      payloadObj.sessionId = sessionId;
    }

    const payload = JSON.stringify(payloadObj);
    socket.write(`${payload}\n`, (err) => {
      if (!err) {
        return;
      }

      const pending = pendingCommands.get(id);
      if (!pending) {
        return;
      }

      clearTimeout(pending.timer);
      pendingCommands.delete(id);
      pending.reject(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

function onEvent(listener) {
  if (typeof listener !== 'function') {
    throw new Error('onEvent requires a listener function.');
  }

  eventListeners.add(listener);

  ensureBridgeSocket().catch((err) => {
    console.error('[cdp-bridge] Failed to connect for onEvent listener:', err);
  });

  return () => {
    eventListeners.delete(listener);
  };
}

function parseActivePort(content) {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length < 2) {
    throw new Error('DevToolsActivePort file format is invalid.');
  }

  const port = Number(lines[0]);
  const endpoint = lines[1].startsWith('/') ? lines[1] : `/${lines[1]}`;

  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`Invalid port in DevToolsActivePort: ${lines[0]}`);
  }

  return { port, endpoint };
}

function readActivePortFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return parseActivePort(raw);
}

function isPidRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }

  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

function acquireSingleInstanceLock(lockPath) {
  try {
    const fd = fs.openSync( lockPath, 'wx');
    fs.writeFileSync(fd, `${process.pid}\n`, 'utf8');
    fs.closeSync(fd);

    return () => {
      if (!fs.existsSync(lockPath)) {
        return;
      }

      try {
        const holder = Number.parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
        if (holder !== process.pid) {
          return;
        }
      } catch {
        return;
      }

      fs.unlinkSync(lockPath);
    };
  } catch (err) {
    if (!err || typeof err !== 'object' || err.code !== 'EEXIST') {
      throw err;
    }
  }

  let existingPid = Number.NaN;
  try {
    existingPid = Number.parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
  } catch {
    // Ignore read errors and try to recover stale lock below.
  }

  if (isPidRunning(existingPid)) {
    throw new Error(`Another instance is already running (pid=${existingPid}). Lock: ${lockPath}`);
  }

  try {
    fs.unlinkSync(lockPath);
  } catch (err) {
    if (!err || typeof err !== 'object' || err.code !== 'ENOENT') {
      throw err;
    }
  }

  return acquireSingleInstanceLock(lockPath);
}

function connectWebSocket(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);

    const onOpen = () => {
      cleanup();
      resolve(ws);
    };

    const onError = (err) => {
      cleanup();
      reject(new Error(`WebSocket Error type: ${err.type}, phase: ${err.eventPhase}, error.stack: ${err.error.stack}`));
    };

    const onClose = () => {
      cleanup();
      reject(new Error('WebSocket closed before open.'));
    };

    function cleanup() {
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('error', onError);
      ws.removeEventListener('close', onClose);
    }

    ws.addEventListener('open', onOpen);
    ws.addEventListener('error', onError);
    ws.addEventListener('close', onClose);
  });
}

function removeSocketIfStale(socketPath) {
  if (!fs.existsSync(socketPath)) {
    return;
  }

  const stat = fs.statSync(socketPath);
  if (!stat.isSocket()) {
    throw new Error(`Refusing to remove non-socket path: ${socketPath}`);
  }

  fs.unlinkSync(socketPath);
}

function normalizeWsData(data) {
  if (typeof data === 'string') {
    return data;
  }

  if (data instanceof ArrayBuffer) {
    return Buffer.from(data);
  }

  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }

  if (Buffer.isBuffer(data)) {
    return data;
  }

  return String(data);
}

function cdpCall(ws, method, params = {}, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const id = Math.floor(Math.random() * 1_000_000_000);

    const onMessage = (event) => {
      let text;
      const raw = normalizeWsData(event.data);
      if (typeof raw === 'string') {
        text = raw;
      } else {
        text = raw.toString('utf8');
      }

      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }

      if (!msg || msg.id !== id) {
        return;
      }

      cleanup();

      if (msg.error) {
        reject(new Error(`CDP ${method} failed: ${msg.error.message || JSON.stringify(msg.error)}`));
        return;
      }

      resolve(msg.result || {});
    };

    const onClose = () => {
      cleanup();
      reject(new Error(`WebSocket closed while waiting for CDP response: ${method}`));
    };

    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`CDP request timeout: ${method}`));
    }, timeoutMs);

    function cleanup() {
      clearTimeout(timer);
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('close', onClose);
    }

    ws.addEventListener('message', onMessage);
    ws.addEventListener('close', onClose);

    ws.send(JSON.stringify({
      id,
      method,
      params,
    }));
  });
}

async function fetchBrowserMeta(ws) {
  const result = await cdpCall(ws, 'Browser.getVersion');
  return {
    Browser: result.product,
    ProtocolVersion: result.protocolVersion,
    UserAgent: result.userAgent,
    V8Version: result.jsVersion,
    Revision: result.revision,
  };
}

function startSocketBridge(ws, socketPath) {
  removeSocketIfStale(socketPath);

  const clients = new Set();
  const pendingById = new Map();

  const cleanupClientRequests = (client) => {
    for (const [id, owner] of pendingById) {
      if (owner === client) {
        pendingById.delete(id);
      }
    }
  };

  const server = net.createServer((client) => {
    clients.add(client);
    let clientBuffer = '';

    client.on('data', (chunk) => {
      clientBuffer += chunk.toString('utf8');

      while (true) {
        const newlineIndex = clientBuffer.indexOf('\n');
        if (newlineIndex === -1) {
          break;
        }

        const frame = clientBuffer.slice(0, newlineIndex).trim();
        clientBuffer = clientBuffer.slice(newlineIndex + 1);

        if (!frame) {
          continue;
        }

        let msg;
        try {
          msg = JSON.parse(frame);
        } catch {
          client.write(
            `${JSON.stringify({
              error: 'Invalid JSON payload from client. Expected newline-delimited CDP JSON messages.',
            })}\n`
          );
          continue;
        }

        if (!msg || typeof msg !== 'object') {
          client.write(
            `${JSON.stringify({
              error: 'Invalid CDP payload from client.',
            })}\n`
          );
          continue;
        }

        if (msg.id !== undefined && msg.id !== null) {
          pendingById.set(msg.id, client);
        }

        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(msg));
        }
      }
    });

    const cleanupClient = () => {
      clients.delete(client);
      cleanupClientRequests(client);
    };

    client.on('close', cleanupClient);
    client.on('error', cleanupClient);
  });

  server.on('error', (err) => {
    console.error('[cdp-bridge] Domain socket server error:', err);
  });

  ws.addEventListener('message', (event) => {
    const raw = normalizeWsData(event.data);
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');

    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }

    if (!msg || typeof msg !== 'object') {
      return;
    }

    if (msg.id === undefined || msg.id === null) {
      const eventText = `${text}\n`;
      for (const client of clients) {
        if (!client.destroyed) {
          client.write(eventText);
        }
      }
      return;
        if (msg.error) {
          pending.reject(
            new Error(
              `CDP ${pending.method} failed: ${
                msg.error.message || JSON.stringify(msg.error)
              }`
            )
          );
          return;
        }
    }

    const targetClient = pendingById.get(msg.id);
    if (!targetClient || targetClient.destroyed) {
      pendingById.delete(msg.id);
      return;
    }

    pendingById.delete(msg.id);
    targetClient.write(`${text}\n`);
  });

  ws.addEventListener('error', () => {
    for (const client of clients) {
      cleanupClientRequests(client);
    }
  });

  ws.addEventListener('close', () => {
    for (const client of clients) {
      client.destroy();
    }
    clients.clear();
    pendingById.clear();
    server.close();
    if (fs.existsSync(socketPath)) {
      fs.unlinkSync(socketPath);
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.removeListener('error', reject);
      resolve({ server, clients });
    });
  });
}

async function connectChromeWithRetry() {
  while (!shuttingDown) {
    try {
      const { port, endpoint } = readActivePortFile(ACTIVE_PORT_FILE);
      const wsUrl = `ws://127.0.0.1:${port}${endpoint}`;
      const ws = await connectWebSocket(wsUrl);
      const meta = await fetchBrowserMeta(ws);
      return { ws, meta };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[cdp-bridge] Waiting for Chrome: ${message}`);
      await sleep(RETRY_MS);
    }
  }

  throw new Error('Shutdown requested before Chrome connection was established.');
}

async function main() {
  const cleanupHandlers = [];
  const releaseLock = acquireSingleInstanceLock(LOCK_PATH);
  cleanupHandlers.push(() => {
    releaseLock();
  });

  const shutdown = () => {
    if (shuttingDown) {
      return;
    }

    shuttingDown = true;

    for (const fn of cleanupHandlers.splice(0)) {
      try {
        fn();
      } catch (err) {
        console.error('[cdp-bridge] Cleanup error:', err);
      }
    }
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  try {
    const { ws, meta } = await connectChromeWithRetry();

    console.log('[cdp-bridge] Connected to Chrome.');
    console.log(
      '[cdp-bridge] Browser meta:',
      JSON.stringify(
        {
          Browser: meta.Browser,
          ProtocolVersion: meta.ProtocolVersion,
          UserAgent: meta.UserAgent,
          V8Version: meta.V8Version,
          Revision: meta.Revision,
        },
        null,
        2
      )
    );

    const { server, clients } = await startSocketBridge(ws, SOCKET_PATH);

    console.log(`[cdp-bridge] Domain socket ready: ${SOCKET_PATH}`);

    cleanupHandlers.push(() => {
      for (const client of clients) {
        client.destroy();
      }
      server.close();
      if (fs.existsSync(SOCKET_PATH)) {
        try {
          fs.unlinkSync(SOCKET_PATH);
        } catch {
          // Ignore cleanup errors on exit.
        }
      }
    });

    cleanupHandlers.push(() => {
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        ws.close();
      }
    });

    await new Promise((resolve) => {
      ws.addEventListener(
        'close',
        (event) => {
          if (!shuttingDown) {
            const reason = event && event.reason ? `, reason=${event.reason}` : '';
            const code = event && typeof event.code === 'number' ? event.code : 'unknown';
            console.error(
              `[cdp-bridge] WebSocket disconnected by browser/user. Bridge will exit. code=${code}${reason}`
            );
          }
          resolve();
        },
        { once: true }
      );
      server.on('close', resolve);
    });
  } catch (err) {
    const message = err instanceof Error ? err.stack || err.message : String(err);
    console.error('[cdp-bridge] Fatal error:', message);
    process.exitCode = 1;
  } finally {
    shutdown();
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  sendCommand,
  onEvent,
};
