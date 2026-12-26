#!/usr/bin/env node
/**
 * Docker-free local service manager for Tomato Live (Windows / macOS / Linux).
 *
 * Commands:
 *   node scripts/local-services.js up      Start local Redis + MongoDB replica set
 *   node scripts/local-services.js status  Show Redis / MongoDB / API health
 *   node scripts/local-services.js down    Stop services started by this script
 *
 * Values come from `.env` (created from `.env.example` when missing). The script
 * needs local binaries:
 *   - Redis: `redis-server` on PATH, `REDIS_SERVER_BIN`, or a portable build in
 *     `.local/tools/redis/` (Windows: Redis or Memurai also auto-detected)
 *   - MongoDB: `mongod` on PATH, `MONGOD_BIN`, or the standard Windows install
 *     directory `C:\Program Files\MongoDB\Server\<version>\bin\mongod.exe`
 *
 * It only stops processes it started itself (tracked in `.local/pids.json`);
 * externally started services are detected and left running.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import IORedis from 'ioredis';
import mongoose from 'mongoose';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_FILE = path.join(ROOT, '.env');
const LOCAL_DIR = process.env.TOMATO_LOCAL_DIR
  ? path.resolve(ROOT, process.env.TOMATO_LOCAL_DIR)
  : path.join(ROOT, '.local');
const PIDS_FILE = path.join(LOCAL_DIR, 'pids.json');
const LOGS_DIR = path.join(LOCAL_DIR, 'logs');
const MONGO_DATA_DIR = path.join(LOCAL_DIR, 'mongo');
const REDIS_DATA_DIR = path.join(LOCAL_DIR, 'redis');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, timeoutMs, intervalMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(intervalMs);
  }
  throw new Error(`${label} timed out after ${timeoutMs}ms`);
}

function tailFile(file, lines = 12) {
  try {
    const text = fs.readFileSync(file, 'utf8').trim();
    if (!text) return '';
    return text.split(/\r?\n/).slice(-lines).join('\n');
  } catch {
    return '';
  }
}

function ensureEnvFile() {
  if (fs.existsSync(ENV_FILE)) return;
  const examplePath = path.join(ROOT, '.env.example');
  if (!fs.existsSync(examplePath)) {
    throw new Error('.env is missing and .env.example was not found');
  }
  const secret = crypto.randomBytes(24).toString('hex');
  const content = fs
    .readFileSync(examplePath, 'utf8')
    .replace(/^JWT_SECRET=.*$/m, `JWT_SECRET=${secret}`);
  fs.writeFileSync(ENV_FILE, content, 'utf8');
  console.log('[local] created .env from .env.example with a random JWT_SECRET');
}

function loadEnv() {
  dotenv.config({ path: ENV_FILE });
}

function parseRedis(env) {
  const raw = env.REDIS_URL || 'redis://127.0.0.1:6379';
  const url = new URL(raw);
  return {
    url: raw,
    host: url.hostname || '127.0.0.1',
    port: Number(url.port || 6379),
  };
}

function parseMongo(env) {
  const raw = env.MONGODB_URI || 'mongodb://127.0.0.1:27017/tomato_live?replicaSet=rs0';
  if (raw.startsWith('mongodb+srv://')) {
    throw new Error(
      'local:up only manages local mongodb:// URIs. For Atlas/remote MongoDB, keep MONGODB_URI and just run npm start.'
    );
  }
  const url = new URL(raw);
  const firstHost = (url.host || '127.0.0.1:27017').split(',')[0];
  const idx = firstHost.lastIndexOf(':');
  const host = (idx === -1 ? firstHost : firstHost.slice(0, idx)) || '127.0.0.1';
  const port = Number(idx === -1 ? 27017 : firstHost.slice(idx + 1)) || 27017;
  const replicaSet = url.searchParams.get('replicaSet') || 'rs0';
  return { uri: raw, host, port, replicaSet };
}

async function probeRedis(url) {
  const client = new IORedis(url, {
    lazyConnect: true,
    connectTimeout: 1200,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    retryStrategy: () => null,
  });
  client.on('error', () => {});
  try {
    await client.connect();
    const pong = await client.ping();
    return pong === 'PONG';
  } catch {
    return false;
  } finally {
    client.disconnect();
  }
}

async function mongoHello(host, port, timeoutMs = 1500) {
  const uri =
    `mongodb://${host}:${port}/admin?directConnection=true` +
    `&serverSelectionTimeoutMS=${timeoutMs}&connectTimeoutMS=${timeoutMs}`;
  const conn = mongoose.createConnection(uri);
  try {
    await conn.asPromise();
    return await conn.db.admin().command({ hello: 1 });
  } catch {
    return null;
  } finally {
    await conn.close().catch(() => {});
  }
}

async function initReplicaSet(host, port, replicaSet) {
  const uri = `mongodb://${host}:${port}/admin?directConnection=true&serverSelectionTimeoutMS=3000`;
  const conn = mongoose.createConnection(uri);
  try {
    await conn.asPromise();
    try {
      await conn.db.admin().command({
        replSetInitiate: {
          _id: replicaSet,
          members: [{ _id: 0, host: `${host}:${port}` }],
        },
      });
      console.log(`[local] initiated MongoDB replica set "${replicaSet}"`);
    } catch (err) {
      const msg = String(err?.message || '');
      if (err?.code === 23 || /already initialized/i.test(msg)) return;
      throw err;
    }
  } finally {
    await conn.close().catch(() => {});
  }
}

async function waitForPrimary(host, port, replicaSet, timeoutMs = 30000) {
  const uri =
    `mongodb://${host}:${port}/admin?replicaSet=${encodeURIComponent(replicaSet)}` +
    '&serverSelectionTimeoutMS=1500&connectTimeoutMS=1500';
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const conn = mongoose.createConnection(uri);
    try {
      await conn.asPromise();
      const hello = await conn.db.admin().command({ hello: 1 });
      last = hello;
      if (hello.isWritablePrimary || hello.ismaster) return hello;
    } catch (err) {
      last = { error: err.message };
    } finally {
      await conn.close().catch(() => {});
    }
    await sleep(500);
  }
  throw new Error(
    `MongoDB did not become PRIMARY for replica set "${replicaSet}" (last: ${JSON.stringify(last)})`
  );
}

function findOnPath(names) {
  const finder = process.platform === 'win32' ? 'where' : 'which';
  for (const name of names) {
    const res = spawnSync(finder, [name], { encoding: 'utf8', windowsHide: true });
    if (res.status === 0) {
      const first = String(res.stdout || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean);
      if (first && fs.existsSync(first)) return first;
    }
  }
  return null;
}

function walkFind(dir, names, maxDepth = 4) {
  if (!fs.existsSync(dir)) return null;
  const stack = [{ dir, depth: 0 }];
  while (stack.length > 0) {
    const { dir: cur, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isFile() && names.includes(entry.name.toLowerCase())) return full;
      if (entry.isDirectory() && depth < maxDepth) {
        stack.push({ dir: full, depth: depth + 1 });
      }
    }
  }
  return null;
}

function findRedis() {
  const envBin = process.env.REDIS_SERVER_BIN;
  if (envBin) {
    if (fs.existsSync(envBin)) return envBin;
    throw new Error(`REDIS_SERVER_BIN does not exist: ${envBin}`);
  }
  const pathBin = findOnPath(['redis-server']);
  if (pathBin) return pathBin;

  const names = ['redis-server.exe', 'redis-server'];
  const localBin = walkFind(path.join(LOCAL_DIR, 'tools', 'redis'), names);
  if (localBin) return localBin;

  const candidates = [];
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    candidates.push(
      path.join(pf, 'Redis', 'redis-server.exe'),
      path.join(pf, 'Memurai', 'memurai.exe'),
      'C:\\Program Files\\Redis\\redis-server.exe',
      'C:\\Program Files\\Memurai\\memurai.exe'
    );
  } else {
    candidates.push(
      '/opt/homebrew/bin/redis-server',
      '/usr/local/bin/redis-server',
      '/usr/bin/redis-server',
      '/opt/local/bin/redis-server'
    );
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    'redis-server was not found. Install Redis (or Memurai on Windows), add it to PATH, ' +
      'set REDIS_SERVER_BIN, or place a portable Redis build in .local/tools/redis/. No Docker needed.'
  );
}

function findMongod() {
  const envBin = process.env.MONGOD_BIN;
  if (envBin) {
    if (fs.existsSync(envBin)) return envBin;
    throw new Error(`MONGOD_BIN does not exist: ${envBin}`);
  }
  const pathBin = findOnPath(['mongod']);
  if (pathBin) return pathBin;

  const names = ['mongod.exe', 'mongod'];
  const localBin = walkFind(path.join(LOCAL_DIR, 'tools', 'mongodb'), names);
  if (localBin) return localBin;

  const candidates = [];
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const serverRoot = path.join(pf, 'MongoDB', 'Server');
    if (fs.existsSync(serverRoot)) {
      const versions = fs
        .readdirSync(serverRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
        .reverse();
      for (const version of versions) {
        candidates.push(path.join(serverRoot, version, 'bin', 'mongod.exe'));
      }
    }
  } else {
    candidates.push(
      '/opt/homebrew/bin/mongod',
      '/opt/homebrew/opt/mongodb-community/bin/mongod',
      '/usr/local/bin/mongod',
      '/usr/bin/mongod',
      '/opt/local/bin/mongod'
    );
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    'mongod was not found. Install MongoDB 8 (Community Server), add it to PATH, ' +
      'set MONGOD_BIN, or place a portable build in .local/tools/mongodb/. No Docker needed.'
  );
}

function spawnDaemon(bin, args, logFile) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const outFd = fs.openSync(logFile, 'a');
  const child = spawn(bin, args, {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', outFd, outFd],
    windowsHide: true,
  });
  child.on('error', (err) => {
    try {
      fs.appendFileSync(logFile, `\n[spawn error] ${err.message}\n`);
    } catch {
      /* ignore */
    }
  });
  child.unref();
  fs.closeSync(outFd);
  return child.pid;
}

function readPids() {
  try {
    return JSON.parse(fs.readFileSync(PIDS_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writePids(state) {
  fs.mkdirSync(LOCAL_DIR, { recursive: true });
  fs.writeFileSync(PIDS_FILE, JSON.stringify(state, null, 2), 'utf8');
}

function isAlive(pid) {
  if (!Number.isFinite(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function up() {
  ensureEnvFile();
  loadEnv();
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  fs.mkdirSync(MONGO_DATA_DIR, { recursive: true });
  fs.mkdirSync(REDIS_DATA_DIR, { recursive: true });

  const redisCfg = parseRedis(process.env);
  const mongoCfg = parseMongo(process.env);
  const state = readPids();

  // ---- Redis ---------------------------------------------------------------
  if (await probeRedis(redisCfg.url)) {
    console.log(`[local] Redis already running at ${redisCfg.url}`);
  } else {
    const bin = findRedis();
    const log = path.join(LOGS_DIR, 'redis.log');
    const bind = redisCfg.host === 'localhost' ? '127.0.0.1' : redisCfg.host;
    const pid = spawnDaemon(
      bin,
      [
        '--port',
        String(redisCfg.port),
        '--bind',
        bind,
        '--dir',
        REDIS_DATA_DIR,
        '--appendonly',
        'yes',
        '--maxmemory-policy',
        'noeviction',
      ],
      log
    );
    state.redis = {
      pid,
      bin,
      port: redisCfg.port,
      startedAt: new Date().toISOString(),
    };
    writePids(state);
    const ready = await waitFor(
      () => probeRedis(redisCfg.url),
      15000,
      300,
      'Redis startup'
    ).catch((err) => {
      const tail = tailFile(log);
      throw new Error(`${err.message}\n--- ${log} ---\n${tail}`);
    });
    if (!ready) throw new Error('Redis did not answer PING');
    console.log(`[local] Redis started (pid ${pid}) at ${redisCfg.url}`);
  }

  // ---- MongoDB (single-node replica set) ----------------------------------
  let hello = await mongoHello(mongoCfg.host, mongoCfg.port);
  if (!hello) {
    const bin = findMongod();
    const log = path.join(LOGS_DIR, 'mongod.log');
    const stdioLog = path.join(LOGS_DIR, 'mongod-stdio.log');
    const pid = spawnDaemon(
      bin,
      [
        '--port',
        String(mongoCfg.port),
        '--bind_ip',
        mongoCfg.host,
        '--replSet',
        mongoCfg.replicaSet,
        '--dbpath',
        MONGO_DATA_DIR,
        '--logpath',
        log,
        '--logappend',
      ],
      stdioLog
    );
    state.mongo = {
      pid,
      bin,
      port: mongoCfg.port,
      replicaSet: mongoCfg.replicaSet,
      startedAt: new Date().toISOString(),
    };
    writePids(state);
    hello = await waitFor(
      () => mongoHello(mongoCfg.host, mongoCfg.port),
      30000,
      500,
      'MongoDB startup'
    ).catch((err) => {
      const tail = tailFile(log);
      throw new Error(`${err.message}\n--- ${log} ---\n${tail}`);
    });
    console.log(
      `[local] MongoDB started (pid ${pid}) on port ${mongoCfg.port} (replSet ${mongoCfg.replicaSet})`
    );
  } else {
    console.log(`[local] MongoDB already reachable on port ${mongoCfg.port}`);
  }

  if (hello.setName && hello.setName !== mongoCfg.replicaSet) {
    throw new Error(
      `MongoDB on port ${mongoCfg.port} belongs to replica set "${hello.setName}", ` +
        `but MONGODB_URI expects "${mongoCfg.replicaSet}". Update MONGODB_URI or use another port.`
    );
  }
  if (!hello.setName) {
    if (hello.isWritablePrimary || hello.ismaster) {
      throw new Error(
        `MongoDB on port ${mongoCfg.port} is a standalone server (transactions need a replica set). ` +
          'Stop it or set MONGODB_URI to a free port such as 27018 and rerun npm run local:up.'
      );
    }
    await initReplicaSet(mongoCfg.host, mongoCfg.port, mongoCfg.replicaSet);
  }
  const primary =
    hello.setName === mongoCfg.replicaSet && (hello.isWritablePrimary || hello.ismaster)
      ? hello
      : await waitForPrimary(mongoCfg.host, mongoCfg.port, mongoCfg.replicaSet);
  if (!primary) throw new Error('MongoDB primary check failed');

  console.log(
    `[local] MongoDB ready: PRIMARY of "${mongoCfg.replicaSet}" at ${mongoCfg.host}:${mongoCfg.port}`
  );
  console.log('[local] Services ready. Start the app with: npm start');
}

async function status() {
  loadEnv();
  const redisCfg = parseRedis(process.env);
  const mongoCfg = parseMongo(process.env);
  const redisOk = await probeRedis(redisCfg.url);
  const hello = await mongoHello(mongoCfg.host, mongoCfg.port);
  const primary =
    Boolean(hello) &&
    hello.setName === mongoCfg.replicaSet &&
    Boolean(hello.isWritablePrimary || hello.ismaster);

  console.log(`[local] .env:    ${fs.existsSync(ENV_FILE) ? ENV_FILE : 'MISSING'}`);
  console.log(
    `[local] Redis:   ${redisCfg.url} -> ${redisOk ? 'READY' : 'DOWN'}`
  );
  if (!hello) {
    console.log(
      `[local] MongoDB: ${mongoCfg.host}:${mongoCfg.port} (replSet ${mongoCfg.replicaSet}) -> DOWN`
    );
  } else if (primary) {
    console.log(
      `[local] MongoDB: ${mongoCfg.host}:${mongoCfg.port} (replSet ${mongoCfg.replicaSet}) -> READY (PRIMARY)`
    );
  } else {
    console.log(
      `[local] MongoDB: ${mongoCfg.host}:${mongoCfg.port} -> UNHEALTHY ` +
        `(setName=${hello.setName || 'none'}, primary=${Boolean(hello.isWritablePrimary || hello.ismaster)})`
    );
  }

  const port = process.env.PORT || 4000;
  const apiUrl = `http://127.0.0.1:${port}/healthz`;
  try {
    const res = await fetch(apiUrl, { signal: AbortSignal.timeout(1500) });
    const text = (await res.text()).trim();
    console.log(`[local] API:     ${apiUrl} -> ${res.status} ${text}`);
  } catch {
    console.log(`[local] API:     ${apiUrl} -> not running`);
  }

  if (!redisOk || !primary) process.exitCode = 1;
}

function down() {
  const state = readPids();
  if (!state.mongo && !state.redis) {
    console.log(
      '[local] nothing to stop (no services started by this script are recorded in .local/pids.json)'
    );
    return;
  }
  for (const name of ['mongo', 'redis']) {
    const entry = state[name];
    if (!entry) continue;
    if (isAlive(entry.pid)) {
      try {
        process.kill(entry.pid);
        console.log(`[local] stopped ${name} (pid ${entry.pid})`);
      } catch (err) {
        console.warn(`[local] could not stop ${name} (pid ${entry.pid}): ${err.message}`);
      }
    } else {
      console.log(`[local] ${name} (pid ${entry.pid}) was not running`);
    }
    delete state[name];
  }
  writePids(state);
}

function help() {
  console.log(
    [
      'Tomato Live - Docker-free local service manager',
      '',
      'Usage: node scripts/local-services.js <command>',
      '',
      'Commands:',
      '  up      Start Redis + MongoDB single-node replica set using local binaries',
      '  status  Show service and API health (exit 0 only when Redis + Mongo primary are ready)',
      '  down    Stop only the services started by this script',
      '',
      'Environment: MONGODB_URI, REDIS_URL, PORT (loaded from .env),',
      '             REDIS_SERVER_BIN, MONGOD_BIN, TOMATO_LOCAL_DIR',
    ].join('\n')
  );
}

async function main() {
  const cmd = (process.argv[2] || 'help').toLowerCase();
  if (cmd === 'up') return up();
  if (cmd === 'status') return status();
  if (cmd === 'down') return down();
  help();
}

main().catch((err) => {
  console.error(`[local] ERROR: ${err.message}`);
  process.exit(1);
});
