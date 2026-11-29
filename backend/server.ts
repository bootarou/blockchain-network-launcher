import express from 'express';
import cors from 'cors';
import { WebSocketServer, WebSocket } from 'ws';
import { spawn, execSync, type ChildProcess } from 'child_process';
import http from 'http';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import yaml from 'js-yaml';
import archiver from 'archiver';
import { BackupFiles } from './backup-files.js';
import { FastSync, createSnapshot, selectedPath, type Snapshot } from './fast-sync.js';
import { LocalRecovery, queueProblems } from './local-recovery.js';
import { NodeRuntime } from './node-runtime.js';
import { CertificateRenewal, CertificateError, redactBootstrapArgs, secretLogFilter } from './certificate-renewal.js';
import AdmZip from 'adm-zip';
import { buildNemesisSeedState } from './nemesis-seed.js';
import { decryptAddressesObj } from './addresses-crypto.js';
import {
  BeaconProducerError,
  collectBeaconPreview,
  generateBeacon,
  type BeaconEndpoints,
} from './beacon.js';

// =============================================================================
// Setup
// =============================================================================

const app = express();
app.use(express.json({ limit: '50mb' }));

// =============================================================================
// Admin authentication
// =============================================================================

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const AUTH_ENABLED = ADMIN_PASSWORD.length > 0;

// Persist the HMAC secret across backend restarts — a per-process random
// secret invalidates every logged-in session on each restart, which the UI
// surfaces as a "random" forced reload on the next button press.  Mixing in
// ADMIN_PASSWORD still invalidates all tokens when the password changes.
function loadOrCreateAuthSecret(): string {
  const secretPath = path.resolve(__dirname, '../shared/.auth-secret');
  let fileSecret = '';
  try {
    fileSecret = fs.readFileSync(secretPath, 'utf-8').trim();
  } catch { /* first run */ }
  if (!fileSecret) {
    fileSecret = crypto.randomBytes(32).toString('hex');
    try {
      fs.writeFileSync(secretPath, fileSecret, { mode: 0o600 });
    } catch { /* fall back to in-memory secret (old behaviour) */ }
  }
  return crypto.createHash('sha256').update(`${fileSecret}:${ADMIN_PASSWORD}`).digest('hex');
}

const AUTH_TOKEN_SECRET = AUTH_ENABLED ? loadOrCreateAuthSecret() : '';
const AUTH_TOKEN_TTL = 24 * 60 * 60 * 1000; // 24 hours

// ── Simple in-memory rate limiter for login ──
const loginAttempts = new Map<string, { count: number; resetAt: number }>();

function isLoginRateLimited(ip: string): boolean {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 }); // 15 min window
    return false;
  }
  entry.count++;
  return entry.count > 5; // max 5 attempts per window
}

// Periodically clean up expired entries (every 30 minutes)
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of loginAttempts) {
    if (now > entry.resetAt) loginAttempts.delete(ip);
  }
}, 30 * 60 * 1000);

/** Generate a signed auth token for a successful login. */
function generateAuthToken(): string {
  const payload = Date.now().toString();
  const hmac = crypto.createHmac('sha256', AUTH_TOKEN_SECRET).update(payload).digest('hex');
  return `${payload}.${hmac}`;
}

/** Verify an auth token is valid (includes TTL check). */
function verifyAuthToken(token: string): boolean {
  const dot = token.indexOf('.');
  if (dot === -1) return false;
  const payload = token.substring(0, dot);
  const hmac = token.substring(dot + 1);
  // Check token age
  const issued = parseInt(payload, 10);
  if (isNaN(issued) || Date.now() - issued > AUTH_TOKEN_TTL) return false;
  const expected = crypto.createHmac('sha256', AUTH_TOKEN_SECRET).update(payload).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(hmac, 'hex'), Buffer.from(expected, 'hex'));
}

// ── Auth endpoints (always available) ──

app.get('/api/auth/status', (_req, res) => {
  res.json({ authRequired: AUTH_ENABLED });
});

app.post('/api/auth/login', (req, res) => {
  if (!AUTH_ENABLED) {
    return res.json({ success: true, token: '' });
  }
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  if (isLoginRateLimited(ip)) {
    return res.status(429).json({ error: 'Too many login attempts. Try again later.' });
  }
  const { password } = req.body ?? {};
  if (!password || typeof password !== 'string') {
    return res.status(401).json({ error: 'Invalid password.' });
  }
  // Timing-safe comparison: hash both values to ensure constant-time check
  // regardless of password length difference.
  const inputHash = crypto.createHash('sha256').update(password).digest();
  const expectedHash = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
  if (!crypto.timingSafeEqual(inputHash, expectedHash)) {
    return res.status(401).json({ error: 'Invalid password.' });
  }
  const token = generateAuthToken();
  res.json({ success: true, token });
});

app.post('/api/auth/verify', (req, res) => {
  if (!AUTH_ENABLED) {
    return res.json({ valid: true });
  }
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : '';
  try {
    res.json({ valid: verifyAuthToken(token) });
  } catch {
    res.json({ valid: false });
  }
});

// ── Auth middleware: protect all /api/* routes below this point ──

app.use('/api', (req, res, next) => {
  if (!AUTH_ENABLED) return next();
  // Allow auth endpoints through (already handled above)
  if (req.path.startsWith('/auth/')) return next();
  // Explorer's nodeWatch-compatible proxy must stay publicly reachable
  // so external Explorer users can load node data without manager login.
  if (req.path === '/explorer-proxy' || req.path.startsWith('/explorer-proxy/')) return next();
  // Support token via Authorization header or _token query param (for download links)
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ')
    ? authHeader.slice(7)
    : (req.query._token as string) || '';
  try {
    if (token && verifyAuthToken(token)) return next();
  } catch { /* invalid token */ }
  res.status(401).json({ error: 'Unauthorized. Please log in.' });
});

const server = http.createServer(app);
// Full snapshot uploads can exceed Node's five-minute default request deadline.
server.requestTimeout = 24 * 60 * 60 * 1000;
const wss = new WebSocketServer({ noServer: true });

// Route WebSocket upgrades: /ws → REST gateway proxy, everything else → our log WS
server.on('upgrade', (request: http.IncomingMessage, socket: import('stream').Duplex, head: Buffer) => {
  const reqUrl = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);

  // ── Authenticate WebSocket upgrades when auth is enabled ──
  if (AUTH_ENABLED) {
    const token = reqUrl.searchParams.get('token') || '';
    try {
      if (!token || !verifyAuthToken(token)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
    } catch {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
  }

  if (reqUrl.pathname === '/ws') {
    // Proxy WebSocket to Symbol REST gateway for Explorer block notifications
    wss.handleUpgrade(request, socket, head, (clientWs) => {
      const upstream = new WebSocket(`ws://${NODE_REST_HOST}:${NODE_REST_PORT}/ws`);

      upstream.on('open', () => {
        // Relay: upstream → client
        // Send as text (not binary) so the browser receives a string
        // instead of a Blob.  symbol-sdk's Listener.js does JSON.parse()
        // on event.data, which fails when it receives a Blob.
        upstream.on('message', (data, isBinary) => {
          if (clientWs.readyState === WebSocket.OPEN) {
            const msg = isBinary ? data : data.toString();
            clientWs.send(msg, { binary: isBinary });
          }
        });
        // Relay: client → upstream
        clientWs.on('message', (data, isBinary) => {
          if (upstream.readyState === WebSocket.OPEN) {
            const msg = isBinary ? data : data.toString();
            upstream.send(msg, { binary: isBinary });
          }
        });
      });

      clientWs.on('close', () => { try { upstream.close(); } catch {} });
      upstream.on('close', () => { try { if (clientWs.readyState === WebSocket.OPEN) clientWs.close(); } catch {} });
      upstream.on('error', () => { try { clientWs.close(); } catch {} });
    });
  } else {
    // Our own log/status WebSocket
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  }
});

const SHARED_DIR = path.resolve(__dirname, '../shared');
const PRESET_PATH = path.join(SHARED_DIR, 'custom-preset.yml');
const UI_META_PATH = path.join(SHARED_DIR, '.ui-meta.json');  // UI-only metadata (preset, assembly)

// Docker-in-Docker fix: symbol-bootstrap internally runs
//   docker run -v <resolved_target_path>/…:/data …
// The Docker daemon (on the host / Docker Desktop VM) must be able to find
// that path.  By mounting /opt/symbol-target at the SAME path in both the
// container AND the VM we guarantee the bind-mount paths match.
const TARGET_DIR = process.env.TARGET_DIR || '/opt/symbol-target';
const SEED_DIR = path.join(SHARED_DIR, 'seed');  // imported seed files from network admin

// Ensure shared directory exists
if (!fs.existsSync(SHARED_DIR)) {
  fs.mkdirSync(SHARED_DIR, { recursive: true });
}

/**
 * Read and JSON-parse a file, stripping UTF-8 BOM (\uFEFF) if present.
 * Windows tools (PowerShell, Notepad, etc.) sometimes prepend a BOM to
 * UTF-8 files.  Node's JSON.parse rejects the BOM with a syntax error,
 * which caused the silent-catch in several places to swallow the metadata
 * and fall back to default values in the UI.
 */
function parseJsonFile(filePath: string): any {
  const content = fs.readFileSync(filePath, 'utf-8').replace(/^\uFEFF/, '');
  return JSON.parse(content);
}

// =============================================================================
// Network status tracking
// =============================================================================

interface NetworkStatus {
  state: 'stopped' | 'starting' | 'running' | 'stopping' | 'error';
  lastCommand: string;
  lastCommandTime: string;
  pid: number | null;
}

let networkStatus: NetworkStatus = {
  state: 'stopped',
  lastCommand: '',
  lastCommandTime: '',
  pid: null,
};

let activeProcess: ChildProcess | null = null;
let isStartSequenceInFlight = false;

const backupFiles = new BackupFiles(path.join(SHARED_DIR, 'backups'));
const fastSync = new FastSync(TARGET_DIR, path.join(SHARED_DIR, 'fast-sync.json'), broadcastLog);
let backupPreparing = false;
const nodeRuntime = new NodeRuntime(TARGET_DIR, path.join(SHARED_DIR, 'node-runtime.json'));
const localRecovery = new LocalRecovery(TARGET_DIR, path.join(SHARED_DIR, 'local-recovery.json'), broadcastLog, undefined, () => nodeRuntime.settings().nofile);
const certificateRenewal = new CertificateRenewal(TARGET_DIR, PRESET_PATH, path.join(SHARED_DIR, 'certificate-renewal.json'), broadcastLog);
let pendingMutations = 0;
app.use('/api', (req, res, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    if (backupPreparing || fastSync.busy || (fastSync.pending && isStartSequenceInFlight)) return res.status(409).json({ error: 'BACKUP_OR_FAST_SYNC_ACTIVE' });
    if (fastSync.pending && !['/fast-sync', '/preset', '/commands/start'].includes(req.path)) {
      return res.status(409).json({ error: 'FAST_SYNC_PENDING: finish or discard the import in Backup first.' });
    }
  }
  if (certificateRenewal.busy && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    return res.status(409).json({ error: 'CERTIFICATE_RENEWAL_ACTIVE', renewal: certificateRenewal.status() });
  }
  if (localRecovery.busy && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)
      && !['/recovery/apply', '/recovery/abandon'].includes(req.path)) {
    return res.status(409).json({ error: 'LOCAL_RECOVERY_ACTIVE', recovery: localRecovery.status() });
  }
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.path.startsWith('/backups')) return next();
  if (backupFiles.busy) {
    return res.status(409).json({ error: 'BACKUP_IN_PROGRESS', message: 'Wait for backup creation to finish.' });
  }
  pendingMutations++;
  let released = false;
  const release = () => { if (!released) { released = true; pendingMutations--; } };
  // end is also called when an async handler completes after its client disconnected.
  const end = res.end;
  res.end = function (...args: any[]) {
    release();
    return (end as Function).apply(this, args);
  } as typeof res.end;
  req.once('aborted', release);
  next();
});

app.get('/api/fast-sync', (_req, res) => res.json({ ...fastSync.eligibility(), job: fastSync.status() }));
app.post('/api/fast-sync', async (req, res) => {
  try {
    if (req.headers['x-fast-sync-trusted'] !== 'yes') return res.status(400).json({ error: 'Confirm that you trust the backup source.' });
    if (!req.is('application/octet-stream')) return res.status(415).json({ error: 'Expected a binary ZIP upload.' });
    req.setTimeout(120000, () => req.destroy(new Error('Upload idle timeout.')));
    if (networkStatus.state !== 'stopped' || pendingMutations > 1 || activeProcess || isStartSequenceInFlight) {
      return res.status(409).json({ error: 'Stop other operations before importing.' });
    }
    const job = await fastSync.receive(req);
    res.status(202).json({ job });
  } catch (e: any) { if (!res.destroyed) res.status(409).json({ error: e.message }); }
});
app.delete('/api/fast-sync', async (_req, res) => {
  try {
    if (pendingMutations > 1 || activeProcess || isStartSequenceInFlight) throw new Error('Another operation is active.');
    await fastSync.discard();
    res.json({ success: true });
  } catch (e: any) { res.status(409).json({ error: e.message }); }
});

app.get('/api/node-runtime', async (_req, res) => {
  try { res.json(await nodeRuntime.status()); }
  catch (e: any) { res.status(500).json({ error: e.message }); }
});
app.post('/api/node-runtime', (req, res) => {
  if (activeProcess || isStartSequenceInFlight || pendingMutations > 1) {
    return res.status(409).json({ error: 'Wait for the current operation to finish.' });
  }
  try { res.json({ settings: nodeRuntime.save(req.body), pendingRestart: true }); }
  catch (e: any) { res.status(400).json({ error: e.message }); }
});

app.get('/api/recovery', (_req, res) => res.json({ job: localRecovery.status(), busy: localRecovery.busy }));
app.post('/api/recovery/apply', async (req, res) => {
  try {
    await localRecovery.apply(req.body?.id);
    networkStatus.state = 'stopped';
    broadcastStatus();
    res.json({ job: localRecovery.status() });
  } catch (e: any) { res.status(409).json({ error: e.message, job: localRecovery.status() }); }
});
app.post('/api/recovery/abandon', async (req, res) => {
  try {
    await localRecovery.abandon(req.body?.id);
    res.json({ job: localRecovery.status() });
  } catch (e: any) { res.status(409).json({ error: e.message, job: localRecovery.status() }); }
});

// =============================================================================
// Node health polling (GET /node/health on the local Symbol REST gateway)
// =============================================================================

interface NodeHealth {
  status: 'unknown' | 'up' | 'down';
  statusCode: number | null;
  apiNode: string;   // from response
  db: string;        // from response
  lastCheck: string; // ISO timestamp
}

let nodeHealth: NodeHealth = {
  status: 'unknown',
  statusCode: null,
  apiNode: '',
  db: '',
  lastCheck: '',
};

// The Symbol REST gateway runs inside Docker at port 3000 by default
const NODE_REST_PORT = process.env.NODE_REST_PORT || '3000';
let NODE_REST_HOST = process.env.NODE_REST_HOST || 'localhost';

async function pollNodeHealth() {
  const url = `http://${NODE_REST_HOST}:${NODE_REST_PORT}/node/health`;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timeout);

    const prev = nodeHealth.status;
    nodeHealth.statusCode = res.status;
    nodeHealth.lastCheck = new Date().toISOString();

    if (res.ok) {
      const body = await res.json() as { status?: { apiNode?: string; db?: string } };
      nodeHealth.apiNode = body.status?.apiNode ?? '';
      nodeHealth.db = body.status?.db ?? '';
      nodeHealth.status = (nodeHealth.apiNode === 'up' && nodeHealth.db === 'up') ? 'up' : 'down';
    } else {
      nodeHealth.status = 'down';
      nodeHealth.apiNode = '';
      nodeHealth.db = '';
    }

    // Only broadcast when status changes or first check
    if (prev !== nodeHealth.status) {
      broadcast('NODE_HEALTH', nodeHealth);
    }
  } catch {
    const prev = nodeHealth.status;
    nodeHealth.status = 'down';
    nodeHealth.statusCode = null;
    nodeHealth.apiNode = '';
    nodeHealth.db = '';
    nodeHealth.lastCheck = new Date().toISOString();
    if (prev !== 'down') {
      broadcast('NODE_HEALTH', nodeHealth);
    }
  }
}

// ---------------------------------------------------------------------------
// waitForNodeHealth – poll /node/health until apiNode=up & db=up or timeout
// ---------------------------------------------------------------------------
async function waitForNodeHealth(timeoutSec: number): Promise<void> {
  const url = `http://${NODE_REST_HOST}:${NODE_REST_PORT}/node/health`;
  const start = Date.now();
  const deadline = start + timeoutSec * 1000;
  let attempt = 0;

  while (Date.now() < deadline) {
    attempt++;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);

      if (res.ok) {
        const body = await res.json() as { status?: { apiNode?: string; db?: string } };
        const apiNode = body.status?.apiNode ?? 'unknown';
        const db = body.status?.db ?? 'unknown';
        broadcastLog(`[HealthCheck] #${attempt}  apiNode=${apiNode}  db=${db}\n`);

        // Update shared state
        nodeHealth.status = (apiNode === 'up' && db === 'up') ? 'up' : 'down';
        nodeHealth.apiNode = apiNode;
        nodeHealth.db = db;
        nodeHealth.statusCode = res.status;
        nodeHealth.lastCheck = new Date().toISOString();
        broadcast('NODE_HEALTH', nodeHealth);

        if (apiNode === 'up' && db === 'up') {
          const elapsed = ((Date.now() - start) / 1000).toFixed(1);
          broadcastLog(`[HealthCheck] ✅ Node is UP (${elapsed}s elapsed)\n`);
          return;
        }
      } else {
        broadcastLog(`[HealthCheck] #${attempt}  HTTP ${res.status}\n`);
      }
    } catch {
      broadcastLog(`[HealthCheck] #${attempt}  not reachable yet...\n`);
    }

    // Wait 5 seconds before next attempt
    await new Promise((r) => setTimeout(r, 5000));
  }

  broadcastLog(`[HealthCheck] ⚠️  Timed out after ${timeoutSec}s – node may still be starting.\n`);
  broadcastLog(`[HealthCheck] Check manually: http://localhost:${NODE_REST_PORT}/node/health\n`);

  // ── Crash detection: check api-node-0 logs for known fatal errors ──
  try {
    const { execSync } = await import('child_process');
    // Container is "api-node-0" for custom networks, "node" for official presets
    const logs = execSync('docker logs api-node-0 --tail 60 2>/dev/null || docker logs node --tail 60 2>&1 || true', {
      timeout: 10_000,
      stdio: 'pipe',
    }).toString();

    // Pattern 1: harvesting outflows / importance mismatch
    const importanceMatch = logs.match(
      /harvesting outflows \((\d+)\) do not add up to power ten multiple of expected importance \((\d+)\)/
    );
    if (importanceMatch) {
      const outflows = importanceMatch[1];
      const importance = importanceMatch[2];
      broadcastLog(`\n[Error] ❌ ノード起動失敗: totalChainImportance の設定エラー\n`);
      broadcastLog(`[Error]   harvesting outflows = ${outflows}\n`);
      broadcastLog(`[Error]   totalChainImportance = ${importance}\n`);
      broadcastLog(`[Error]   制約: outflows ÷ totalChainImportance が 10 の冪乗（1, 10, 100, ...）でなければなりません。\n`);
      broadcastLog(`[Error]   修正方法: 設定画面で totalChainImportance を ${outflows} に変更し、\n`);
      broadcastLog(`[Error]   完全初期化 → 再起動してください。\n\n`);
    }

    // Pattern 2: generation hash mismatch
    if (logs.includes('invalid generation hash proof')) {
      broadcastLog(`\n[Error] ❌ ノード起動失敗: nemesis ブロックの generation hash 不一致\n`);
      broadcastLog(`[Error]   完全初期化して再起動してください。\n\n`);
    }

    // Pattern 4: nemesis public key mismatch
    const nemesisPkMismatch = logs.includes('nemesis public key does not match network');
    if (nemesisPkMismatch) {
      broadcastLog(`\n[Error] ❌ ノード起動失敗: nemesis 公開鍵がネットワークと一致しません\n`);
      broadcastLog(`[Error]   nemesis ブロックの署名者公開鍵が、ノードのネットワーク設定と異なっています。\n`);
      broadcastLog(`[Error]   原因: 別のネットワークの nemesis seed / データが混在している可能性があります。\n`);
      broadcastLog(`[Error]   修正方法: 完全初期化（Full Reset）を実行し、正しいネットワーク設定で再起動してください。\n`);
      broadcastLog(`[Error]   Join モードの場合は、接続先ホストの共有パッケージを再取得してください。\n\n`);
    }

    // Pattern 3: generic fatal
    if (logs.includes('<fatal>') && !importanceMatch && !logs.includes('invalid generation hash proof') && !nemesisPkMismatch) {
      const fatalLines = logs.split('\n').filter(l => l.includes('<fatal>') || l.includes('std::exception::what'));
      for (const line of fatalLines.slice(0, 3)) {
        broadcastLog(`[Error] ${line.trim()}\n`);
      }
    }
  } catch { /* log check failed — not critical */ }
}

// Poll every 10 seconds
setInterval(pollNodeHealth, 10_000);
// Initial check after 3 seconds (give the server time to start)
setTimeout(pollNodeHealth, 3000);

// =============================================================================
// WebSocket — real-time log broadcast
// =============================================================================

const clients = new Set<WebSocket>();

wss.on('connection', (ws) => {
  clients.add(ws);
  ws.send(
    JSON.stringify({
      type: 'LOG',
      data: `[System] Connected to Symbol Network Manager (${new Date().toISOString()})`,
    })
  );
  // Send current status immediately
  ws.send(JSON.stringify({ type: 'STATUS', data: networkStatus }));
  ws.send(JSON.stringify({ type: 'NODE_HEALTH', data: nodeHealth }));

  ws.on('close', () => {
    clients.delete(ws);
  });
});

function broadcast(type: string, data: unknown) {
  const msg = JSON.stringify({ type, data });
  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(msg);
    }
  }
}

function broadcastLog(message: string) {
  process.stdout.write(message);
  broadcast('LOG', message);
}

function broadcastStatus() {
  broadcast('STATUS', networkStatus);
}

// =============================================================================
// Preset endpoints
// =============================================================================

/**
 * Convert our flat PresetConfig JSON to the nested structure that
 * symbol-bootstrap expects in a custom preset YAML file.
 *
 * symbol-bootstrap start -p <base> -a <assembly> -c custom-preset.yml
 *   ↑ base preset & assembly are CLI args, NOT in the file.
 *   The file only contains override properties.
 */
function flatConfigToBootstrapPreset(flat: Record<string, unknown>): Record<string, unknown> {
  const doc: Record<string, unknown> = {};

  // preset and assembly are saved separately in .ui-meta.json
  // and passed as CLI args (-p / -a), NOT included in the YAML.

  doc.privateKeySecurityMode = flat.privateKeySecurityMode;

  // ── Docker images ──
  if (flat.symbolServerImage) doc.symbolServerImage = flat.symbolServerImage;
  if (flat.symbolRestImage) doc.symbolRestImage = flat.symbolRestImage;
  if (flat.symbolServerToolsImage) doc.symbolServerToolsImage = flat.symbolServerToolsImage;
  // Note: symbolExplorerImage, symbolFaucetImage, symbolAgentImage are intentionally
  // NOT written to the bootstrap preset. Explorer is managed by ExplorerManager
  // (bootarou/explorer-smd build), not via the official symbolplatform image.

  // ── Nodes / Gateways ──
  // Normalize advertised roles to match the voting flag. Catapult's
  // finalization sync only pulls from peers advertising the Voting role,
  // so a voting node that omits it stalls finalization on every joiner.
  if (flat.nodes) {
    doc.nodes = (flat.nodes as Record<string, unknown>[]).map((node) => {
      if (typeof node.roles !== 'string' || typeof node.voting !== 'boolean') return node;
      const roles = node.roles.split(',').map((r) => r.trim()).filter(Boolean);
      const hasVoting = roles.includes('Voting');
      if (node.voting && !hasVoting) roles.push('Voting');
      if (!node.voting && hasVoting) roles.splice(roles.indexOf('Voting'), 1);
      return { ...node, roles: roles.join(',') };
    });
  }
  if (flat.gateways) {
    // Strip databaseHost — symbol-bootstrap resolves the correct DB service
    // name internally; overriding it in the custom preset causes a mismatch
    // between the generated service name and the depends_on reference.
    const cleanGateways = (flat.gateways as Record<string, unknown>[]).map((gw) => {
      const { databaseHost, ...rest } = gw;
      return rest;
    });
    doc.gateways = cleanGateways;
  } else if (flat.nodes && Array.isArray(flat.nodes)) {
    // Auto-fix: assembly-dual.yml defaults to apiNodeName='node'. If the first
    // node is renamed (e.g. to 'api-node-0'), the gateway config still references
    // 'node' and bootstrap fails trying to scan nodes/node/server-config/resources.
    // Override the gateway to reference the actual node name.
    const firstNodeName = (flat.nodes[0] as Record<string, unknown>)?.name as string | undefined;
    if (firstNodeName && firstNodeName !== 'node') {
      doc.gateways = [{
        name: 'rest-gateway',
        apiNodeName: firstNodeName,
        apiNodeHost: firstNodeName,
        apiNodeBrokerHost: 'broker',
      }];
    }
  }

  // ── networkProperties (nested structure) ──
  const networkProps: Record<string, unknown> = {};

  // Top-level network identity
  if (flat.nemesisGenerationHashSeed) networkProps.nemesisGenerationHashSeed = flat.nemesisGenerationHashSeed;
  if (flat.nemesisSignerPublicKey) networkProps.nemesisSignerPublicKey = flat.nemesisSignerPublicKey;
  if (flat.nodeEqualityStrategy) networkProps.nodeEqualityStrategy = flat.nodeEqualityStrategy;
  if (flat.epochAdjustment) networkProps.epochAdjustment = flat.epochAdjustment;
  // networkType / networkIdentifier: write into networkProperties so that
  // bootstrapPresetToFlat() can read them back on next load, and also
  // promote to top-level below so mustache templates pick them up.
  if (flat.networkType) networkProps.networkType = flat.networkType;
  if (flat.networkIdentifier !== undefined && flat.networkIdentifier !== null && flat.networkIdentifier !== '')
    networkProps.networkIdentifier = flat.networkIdentifier;

  // Chain sub-section
  const chain: Record<string, unknown> = {};
  const chainKeys = [
    'enableVerifiableState', 'enableVerifiableReceipts',
    'currencyMosaicId', 'harvestingMosaicId',
    'blockGenerationTargetTime', 'blockTimeSmoothingFactor',
    'maxBlockFutureTime',
    'importanceGrouping', 'importanceActivityPercentage',
    'maxRollbackBlocks', 'maxDifficultyBlocks',
    'defaultDynamicFeeMultiplier', 'maxTransactionLifetime',
    'maxTransactionsPerBlock', 'maxBlockCacheSize',
    'maxMosaicAtomicUnits', 'totalChainImportance',
    'minHarvesterBalance', 'maxHarvesterBalance',
    'minVoterBalance', 'votingSetGrouping', 'maxVotingKeysPerAccount',
    'minVotingKeyLifetime', 'maxVotingKeyLifetime',
    'harvestBeneficiaryPercentage', 'harvestNetworkPercentage',
    'harvestNetworkFeeSinkAddress', 'harvestNetworkFeeSinkAddressV1',
    'initialCurrencyAtomicUnits',
  ];
  for (const k of chainKeys) {
    if (flat[k] !== undefined && flat[k] !== null && flat[k] !== '') {
      chain[k] = flat[k];
    }
  }
  if (Object.keys(chain).length > 0) networkProps.chain = chain;

  // Plugin sub-section
  const plugin: Record<string, unknown> = {};
  const pluginKeys = [
    // Aggregate
    'maxTransactionsPerAggregate', 'maxCosignaturesPerAggregate',
    'enableStrictCosignatureCheck', 'enableBondedAggregateSupport',
    'maxBondedTransactionLifetime',
    // Hash Lock
    'lockedFundsPerAggregate', 'maxHashLockDuration',
    // Secret Lock
    'maxSecretLockDuration', 'minProofSize', 'maxProofSize',
    // Metadata
    'maxValueSize',
    // Mosaic
    'maxMosaicsPerAccount', 'maxMosaicDuration', 'maxMosaicDivisibility',
    'mosaicRentalFeeSinkAddress', 'mosaicRentalFeeSinkAddressV1', 'mosaicRentalFee',
    // Namespace
    'maxNamespacesPerAccount', 'maxNameSize', 'maxNamespaceDepth',
    'maxChildNamespaces', 'minNamespaceDuration', 'maxNamespaceDuration',
    'namespaceGracePeriodDuration', 'reservedRootNamespaceNames',
    'namespaceRentalFeeSinkAddress', 'namespaceRentalFeeSinkAddressV1',
    'rootNamespaceRentalFeePerBlock', 'childNamespaceRentalFee',
    // Multisig
    'maxMultisigDepth', 'maxCosignatoriesPerAccount', 'maxCosignedAccountsPerAccount',
    // Restriction
    'maxAccountRestrictionValues', 'maxMosaicRestrictionValues',
    // Transfer
    'maxMessageSize',
  ];
  for (const k of pluginKeys) {
    if (flat[k] !== undefined && flat[k] !== null && flat[k] !== '') {
      plugin[k] = flat[k];
    }
  }
  if (Object.keys(plugin).length > 0) networkProps.plugin = plugin;

  if (Object.keys(networkProps).length > 0) doc.networkProperties = networkProps;

  // ── Explorer / Faucet ──
  if (flat.explorerEnabled) {
    doc.explorer = { port: flat.explorerPort ?? 8090 };
  }
  if (flat.faucetEnabled) {
    doc.faucet = { port: flat.faucetPort ?? 4000, amount: flat.faucetAmount ?? 500000000 };
  }

  // ── Finalization (consensus-relevant subset) ──
  // These are top-level preset keys that feed config-finalization.properties.
  // REST never exposes them, so a joining node otherwise silently keeps the
  // base preset's defaults and can disagree with the network on whether a
  // block is finalized.  Written as scalars, so a custom preset value cleanly
  // overrides the base preset (unlike the inflation map, where absent keys
  // survive the merge).
  for (const key of [
    'finalizationSize', 'finalizationThreshold',
    'maxHashesPerPoint', 'prevoteBlocksMultiple', 'treasuryReissuanceEpoch',
  ] as const) {
    if (flat[key] !== undefined && flat[key] !== '') doc[key] = Number(flat[key]);
  }
  if (Array.isArray(flat.treasuryReissuanceEpochIneligibleVoterAddresses)
      && flat.treasuryReissuanceEpochIneligibleVoterAddresses.length > 0) {
    doc.treasuryReissuanceEpochIneligibleVoterAddresses =
      [...flat.treasuryReissuanceEpochIneligibleVoterAddresses as string[]];
  }

  // ── Inflation schedule (custom/private networks) ──
  if (Array.isArray(flat.inflation) && flat.inflation.length > 0) {
    const inflObj: Record<string, unknown> = {};
    for (const entry of flat.inflation as { startHeight: number; amount: string }[]) {
      inflObj[`starting-at-height-${entry.startHeight}`] = entry.amount;
    }
    doc.inflation = inflObj;
  }

  // ── Nemesis mosaics (bootstrap only) ──
  if (flat.baseNamespace) doc.baseNamespace = flat.baseNamespace;
  let singleCurrencyMode = false;
  if (Array.isArray(flat.nemesisMosaics) && flat.nemesisMosaics.length > 0) {
    // Ensure supply values are plain numbers (strip apostrophe formatting)
    const sanitizedMosaics = flat.nemesisMosaics.map((m: any) => {
      const copy = { ...m };
      if (typeof copy.supply === 'string') {
        const stripped = copy.supply.replace(/'/g, '');
        if (/^\d+$/.test(stripped)) {
          copy.supply = parseInt(stripped, 10);
        }
      }
      return copy;
    });
    doc.nemesis = { mosaics: sanitizedMosaics };

    // Single-currency mode: when only 1 mosaic is defined, harvestingMosaicId
    // should equal currencyMosaicId.  However, symbol-bootstrap's _.merge()
    // merges arrays by index, so the base preset's 2nd mosaic (harvest) survives.
    // To work around this: (1) set totalChainImportance = currency supply so
    // nemgen balances are correct, (2) after config, patch harvestingMosaicId.
    if (sanitizedMosaics.length === 1) {
      singleCurrencyMode = true;
    }
  }

  // ── Top-level field overrides ──
  // symbol-bootstrap's mustache templates read fields from the top level of the
  // merged preset (e.g. {{{toAmount initialCurrencyAtomicUnits}}}). Setting them
  // only under networkProperties.chain does NOT override the base preset's
  // top-level values.  We therefore duplicate every chain / plugin field that
  // could be overridden by the user at the document root so that the mustache
  // templates pick them up.
  const topLevelOverrideKeys = [
    // chain section
    'enableVerifiableState', 'enableVerifiableReceipts',
    'blockGenerationTargetTime', 'blockTimeSmoothingFactor',
    'maxBlockFutureTime',
    'importanceGrouping', 'importanceActivityPercentage',
    'maxRollbackBlocks', 'maxDifficultyBlocks',
    'defaultDynamicFeeMultiplier', 'maxTransactionLifetime',
    'maxTransactionsPerBlock', 'maxBlockCacheSize',
    'maxMosaicAtomicUnits', 'totalChainImportance',
    'initialCurrencyAtomicUnits',
    'minHarvesterBalance', 'maxHarvesterBalance',
    'minVoterBalance', 'votingSetGrouping',
    'maxVotingKeysPerAccount', 'minVotingKeyLifetime', 'maxVotingKeyLifetime',
    'harvestBeneficiaryPercentage', 'harvestNetworkPercentage',
    // plugin section
    'maxTransactionsPerAggregate', 'maxCosignaturesPerAggregate',
    'enableStrictCosignatureCheck', 'enableBondedAggregateSupport',
    'maxBondedTransactionLifetime',
    'lockedFundsPerAggregate', 'maxHashLockDuration',
    'maxSecretLockDuration', 'minProofSize', 'maxProofSize',
    'maxValueSize',
    'maxMosaicsPerAccount', 'maxMosaicDuration', 'maxMosaicDivisibility',
    'mosaicRentalFee',
    'maxNamespacesPerAccount', 'maxNameSize', 'maxNamespaceDepth',
    'maxChildNamespaces', 'minNamespaceDuration', 'maxNamespaceDuration',
    'namespaceGracePeriodDuration', 'reservedRootNamespaceNames',
    'rootNamespaceRentalFeePerBlock', 'childNamespaceRentalFee',
    'maxMultisigDepth', 'maxCosignatoriesPerAccount', 'maxCosignedAccountsPerAccount',
    'maxAccountRestrictionValues', 'maxMosaicRestrictionValues',
    'maxMessageSize',
  ];
  for (const k of topLevelOverrideKeys) {
    if (flat[k] !== undefined && flat[k] !== null && flat[k] !== '') {
      // symbol-bootstrap reads top-level fields as-is (no apostrophe stripping).
      // Values like "50'000'000'000'000" must be converted to plain numbers so
      // that internal arithmetic (Math.min, Math.floor etc.) works correctly.
      const raw = flat[k];
      if (typeof raw === 'string' && /^\d[\d']*$/.test(raw)) {
        const num = Number(raw.replace(/'/g, ''));
        doc[k] = isNaN(num) ? raw : num;
      } else {
        doc[k] = raw;
      }
    }
  }

  // ── Single-currency mode: totalChainImportance must equal currency supply ──
  // When only one nemesis mosaic is defined, we force harvestingMosaicId =
  // currencyMosaicId after `symbol-bootstrap config`.  Catapult validates that
  // totalChainImportance equals the total supply of the harvesting mosaic in
  // the nemesis block.  Since the harvesting mosaic IS the currency mosaic in
  // this mode, totalChainImportance must be the currency supply.
  if (singleCurrencyMode) {
    const mosaics = ((doc.nemesis as Record<string, unknown>)?.mosaics) as any[];
    if (mosaics?.length >= 1) {
      const rawSupply = mosaics[0].supply;
      const numericSupply = typeof rawSupply === 'number'
        ? rawSupply
        : Number(String(rawSupply).replace(/'/g, ''));
      if (!isNaN(numericSupply)) {
        doc.totalChainImportance = numericSupply;
        const np = doc.networkProperties as Record<string, unknown> | undefined;
        if (np?.chain) {
          (np.chain as Record<string, unknown>).totalChainImportance = String(numericSupply);
        }

        // Ensure maxHarvesterBalance is at least the total supply.
        // In single-currency mode the harvesting mosaic IS the currency mosaic,
        // so accounts may hold a large share of the total supply.  If
        // maxHarvesterBalance is left at the default (50 000 000 000 000) these
        // accounts would exceed the cap and fail canHarvest().
        if (!flat.maxHarvesterBalance) {
          doc.maxHarvesterBalance = numericSupply;
          if (np?.chain) {
            (np.chain as Record<string, unknown>).maxHarvesterBalance = String(numericSupply);
          }
        }
      }
    }
  }

  return doc;
}

/**
 * Reverse: bootstrap preset YAML → our flat config (for re-import)
 */
function bootstrapPresetToFlat(doc: Record<string, unknown>): Record<string, unknown> {
  const flat: Record<string, unknown> = {};

  // preset/assembly come from .ui-meta.json, not from the YAML
  // Legacy support: if _preset/_assembly exist in old files, extract them
  if (doc._preset) { flat.preset = doc._preset; delete doc._preset; }
  if (doc._assembly) { flat.assembly = doc._assembly; delete doc._assembly; }

  // Top-level simple keys
  const topKeys = [
    'privateKeySecurityMode',
    'symbolServerImage', 'symbolRestImage', 'symbolServerToolsImage',
    // symbolExplorerImage/symbolFaucetImage/symbolAgentImage excluded:
    // Explorer is managed by ExplorerManager (SMD build)
    'nodes', 'gateways',
  ];
  for (const k of topKeys) {
    if (doc[k] !== undefined) flat[k] = doc[k];
  }

  // databaseHost is stripped from gateways on save (symbol-bootstrap resolves
  // the DB service name itself) — refill the default so the UI field is not
  // blank/uncontrolled when the preset is loaded back.
  if (Array.isArray(flat.gateways)) {
    flat.gateways = (flat.gateways as Record<string, unknown>[]).map((gw) => ({ databaseHost: 'db', ...gw }));
  }

  // Flatten networkProperties
  const np = doc.networkProperties as Record<string, unknown> | undefined;
  if (np) {
    // Top-level network identity keys
    const npTopKeys = [
      'nemesisGenerationHashSeed', 'nemesisSignerPublicKey',
      'nodeEqualityStrategy', 'epochAdjustment',
      'networkIdentifier', 'networkType',
    ];
    for (const k of npTopKeys) {
      if (np[k] !== undefined && np[k] !== null && np[k] !== '') flat[k] = np[k];
    }

    const chain = np.chain as Record<string, unknown> | undefined;
    if (chain) Object.assign(flat, chain);

    const plugin = np.plugin as Record<string, unknown> | undefined;
    if (plugin) Object.assign(flat, plugin);
  }

  // Flatten explorer / faucet
  const exp = doc.explorer as Record<string, unknown> | undefined;
  if (exp) {
    flat.explorerEnabled = true;
    if (exp.port) flat.explorerPort = exp.port;
  }
  const fau = doc.faucet as Record<string, unknown> | undefined;
  if (fau) {
    flat.faucetEnabled = true;
    if (fau.port) flat.faucetPort = fau.port;
    if (fau.amount) flat.faucetAmount = fau.amount;
  }

  // Flatten finalization
  for (const key of [
    'finalizationSize', 'finalizationThreshold',
    'maxHashesPerPoint', 'prevoteBlocksMultiple', 'treasuryReissuanceEpoch',
  ] as const) {
    if (doc[key] !== undefined) flat[key] = Number(doc[key]);
  }
  if (Array.isArray(doc.treasuryReissuanceEpochIneligibleVoterAddresses)) {
    flat.treasuryReissuanceEpochIneligibleVoterAddresses =
      (doc.treasuryReissuanceEpochIneligibleVoterAddresses as unknown[]).map(String);
  }

  // Flatten inflation
  const infl = doc.inflation as Record<string, unknown> | undefined;
  if (infl && typeof infl === 'object' && !Array.isArray(infl)) {
    const entries = Object.entries(infl)
      .map(([k, v]) => {
        const m = k.match(/starting-at-height-(\d+)/);
        return m ? { startHeight: Number(m[1]), amount: String(v) } : null;
      })
      .filter(Boolean)
      .sort((a: any, b: any) => a.startHeight - b.startHeight);
    flat.inflation = entries;
  }

  // Flatten nemesis mosaics
  if (doc.baseNamespace) flat.baseNamespace = doc.baseNamespace;
  const nemesis = doc.nemesis as Record<string, unknown> | undefined;
  if (nemesis?.mosaics && Array.isArray(nemesis.mosaics)) {
    flat.nemesisMosaics = nemesis.mosaics;
  }

  return flat;
}

// Save preset (accepts flat JSON body, writes nested YAML for symbol-bootstrap)
app.post('/api/preset', (req, res) => {
  try {
    const configData = req.body;
    if (!configData || typeof configData !== 'object') {
      return res.status(400).json({ error: 'Invalid request body.' });
    }
    // Save UI metadata (preset, assembly, catapultVersion) separately
    const uiMeta: Record<string, unknown> = {
      preset: configData.preset ?? 'bootstrap',
      assembly: configData.assembly ?? 'dual',
      catapultVersion: configData.catapultVersion ?? 'v3',
      networkType: configData.networkType ?? 'privateTest',
      networkIdentifier: configData.networkIdentifier ?? 168,
      networkName: configData.networkName ?? '',
    };
    // Persist source node URL for peer discovery on start
    if (configData.sourceNodeUrl) {
      uiMeta.sourceNodeUrl = String(configData.sourceNodeUrl);
    }
    // Persist Docker Host Mode setting
    if (configData.dockerHostMode !== undefined) {
      uiMeta.dockerHostMode = !!configData.dockerHostMode;
    }
    // Persist inflation entries for config-inflation.properties patching
    if (Array.isArray(configData.inflation)) {
      uiMeta.inflation = configData.inflation;
    }
    // Persist user-set values for CUSTOM_CONFIG_PATCHES keys (custom server
    // image testing). Empty values are dropped → .env default applies.
    {
      const customKeys = CUSTOM_EXTRA_PATCH_DEFAULTS.flatMap((p) => Object.keys(p.props));
      if (customKeys.length > 0) {
        const vals: Record<string, string> = {};
        for (const k of customKeys) {
          const v = configData[k];
          if (v !== undefined && v !== null && String(v).trim() !== '') {
            vals[k] = String(v).trim();
          }
        }
        uiMeta.customConfigValues = vals;
      }
    }
    fs.writeFileSync(UI_META_PATH, JSON.stringify(uiMeta, null, 2), 'utf8');

    const structured = flatConfigToBootstrapPreset(configData);
    const yamlStr = yaml.dump(structured, { lineWidth: 120, noRefs: true, quotingType: "'", forceQuotes: false });
    fs.writeFileSync(PRESET_PATH, yamlStr, 'utf8');
    res.json({ success: true, message: 'Preset saved successfully.' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Load preset (returns flat JSON for the UI)
app.get('/api/preset', (req, res) => {
  try {
    if (fs.existsSync(PRESET_PATH)) {
      const file = fs.readFileSync(PRESET_PATH, 'utf8');
      const data = yaml.load(file) as Record<string, unknown>;

      // If nested format (has networkProperties), flatten it
      let flat: Record<string, unknown>;
      if (data && data.networkProperties) {
        flat = bootstrapPresetToFlat(data);
      } else {
        // Already flat (legacy format) — return as-is
        flat = data ?? {};
      }

      // Merge in UI metadata (preset, assembly, etc.)
      // Note: meta is merged FIRST so that flat (from custom-preset.yml) takes
      // precedence for any keys that exist in both.
      if (fs.existsSync(UI_META_PATH)) {
        try {
          const meta = parseJsonFile(UI_META_PATH);
          flat = mergeCustomConfigMetadata(flat, meta);
        } catch { /* ignore corrupt meta */ }
      }

      // ── Authoritative values from generated config-network.properties ──
      // custom-preset.yml / .ui-meta.json store the values the USER entered at
      // config time, which may differ from what symbol-bootstrap actually wrote
      // during nemesis generation.  Fields like generationHashSeed and
      // networkIdentifier are computed / chosen by bootstrap and MUST be read
      // from the generated config to avoid showing stale / wrong values.
      // If the user saves the preset while stale values are shown, they would
      // overwrite the correct settings and break the network on next start.
      const generatedConfigPath = path.join(TARGET_DIR, 'nodes');
      if (fs.existsSync(generatedConfigPath)) {
        const nodeDirs = fs.readdirSync(generatedConfigPath);
        for (const nodeDir of nodeDirs) {
          const cfgPath = path.join(generatedConfigPath, nodeDir, 'server-config', 'resources', 'config-network.properties');
          if (!fs.existsSync(cfgPath)) continue;
          const cfgContent = fs.readFileSync(cfgPath, 'utf-8');

          // networkIdentifier / networkType
          // Bootstrap writes the symbolic name (testnet, mainnet, private, privateTest)
          const idMatch = cfgContent.match(/^identifier\s*=\s*(\S+)/m);
          if (idMatch) {
            const rawId = idMatch[1].trim();
            const NAME_TO_ID: Record<string, number> = {
              mainnet: 104, testnet: 152, private: 120, privateTest: 168,
            };
            if (NAME_TO_ID[rawId] !== undefined) {
              flat.networkIdentifier = NAME_TO_ID[rawId];
              flat.networkType = rawId;
            } else if (/^[0-9A-Fa-f]+$/.test(rawId)) {
              flat.networkIdentifier = parseInt(rawId, 16);
            } else if (/^\d+$/.test(rawId)) {
              flat.networkIdentifier = parseInt(rawId, 10);
            }
          }

          // generationHashSeed — bootstrap rewrites this during nemesis generation.
          // The value in custom-preset.yml (nemesisGenerationHashSeed) is the
          // SEED used as INPUT to nemgen, not the final hash in the nemesis block.
          // The actual value that nodes use to verify blocks is generationHashSeed
          // in config-network.properties.
          const ghMatch = cfgContent.match(/^generationHashSeed\s*=\s*(\S+)/m);
          if (ghMatch) {
            flat.nemesisGenerationHashSeed = ghMatch[1].trim();
          }

          // nemesisSignerPublicKey — may also differ after bootstrap processing
          const nspkMatch = cfgContent.match(/^nemesisSignerPublicKey\s*=\s*(\S+)/m);
          if (nspkMatch) {
            flat.nemesisSignerPublicKey = nspkMatch[1].trim();
          }

          // Sink addresses — generated by bootstrap from the nemesis signer key.
          // They are NOT stored in custom-preset.yml, so without this block the UI
          // would show blank fields for all three "Fee Sink" categories (harvesting,
          // mosaic, namespace).  Read them from config-network.properties so the
          // user sees the actual running values.  If saved back via POST /api/preset
          // they are written to the YAML and bootstrap will use them as-is on the
          // next run (safe, because they are the same values bootstrap would derive).
          const sinkAddressFields: Array<[string, string]> = [
            ['harvestNetworkFeeSinkAddressV1', 'harvestNetworkFeeSinkAddressV1'],
            ['harvestNetworkFeeSinkAddress',   'harvestNetworkFeeSinkAddress'],
            ['mosaicRentalFeeSinkAddressV1',   'mosaicRentalFeeSinkAddressV1'],
            ['mosaicRentalFeeSinkAddress',     'mosaicRentalFeeSinkAddress'],
            ['namespaceRentalFeeSinkAddressV1','namespaceRentalFeeSinkAddressV1'],
            ['namespaceRentalFeeSinkAddress',  'namespaceRentalFeeSinkAddress'],
          ];
          for (const [propKey, flatKey] of sinkAddressFields) {
            const m = cfgContent.match(new RegExp(`^${propKey}[ \\t]*=[ \\t]*(\\S+)`, 'm'));
            if (m) flat[flatKey] = m[1].trim();
          }

          break; // Only need one node
        }
      }

      res.json(flat);
    } else {
      res.json(null);
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Download preset as raw YAML
app.get('/api/preset/download', (req, res) => {
  try {
    if (fs.existsSync(PRESET_PATH)) {
      res.setHeader('Content-Type', 'application/x-yaml');
      res.setHeader('Content-Disposition', 'attachment; filename="custom-preset.yml"');
      res.sendFile(PRESET_PATH);
    } else {
      res.status(404).json({ error: 'No preset file found.' });
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Upload / import preset (YAML or JSON body)
app.post('/api/preset/import', (req, res) => {
  try {
    const { content, format } = req.body as { content: string; format: 'yaml' | 'json' };
    let parsed: unknown;

    if (format === 'json') {
      parsed = JSON.parse(content);
    } else {
      parsed = yaml.load(content);
    }

    // Write as YAML
    const yamlStr = yaml.dump(parsed, { lineWidth: 120, noRefs: true });
    fs.writeFileSync(PRESET_PATH, yamlStr, 'utf8');

    res.json({ success: true, data: parsed });
  } catch (err: any) {
    res.status(400).json({ error: 'Failed to parse preset: ' + err.message });
  }
});

// =============================================================================
// Addresses endpoint
// =============================================================================

app.get('/api/addresses', (req, res) => {
  const addressPath = path.join(TARGET_DIR, 'addresses.yml');
  try {
    if (fs.existsSync(addressPath)) {
      const file = fs.readFileSync(addressPath, 'utf8');
      const data = yaml.load(file);
      res.json(data);
    } else {
      res.status(404).json({ error: 'Addresses file not found. Start the network first.' });
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Download addresses as file
app.get('/api/addresses/download', (req, res) => {
  const addressPath = path.join(TARGET_DIR, 'addresses.yml');
  try {
    if (fs.existsSync(addressPath)) {
      res.setHeader('Content-Type', 'application/x-yaml');
      res.setHeader('Content-Disposition', 'attachment; filename="addresses.yml"');
      res.sendFile(addressPath);
    } else {
      res.status(404).json({ error: 'Addresses file not found.' });
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// =============================================================================
// Address Viewer — Decrypt private keys & fetch balances
// =============================================================================

// Decrypt addresses with password
app.post('/api/addresses/decrypt', (req, res) => {
  const { password } = req.body;
  if (!password) {
    return res.status(400).json({ error: 'Password is required.' });
  }

  const addressPath = path.join(TARGET_DIR, 'addresses.yml');
  try {
    if (!fs.existsSync(addressPath)) {
      return res.status(404).json({ error: 'Addresses file not found. Start the network first.' });
    }
    const file = fs.readFileSync(addressPath, 'utf8');
    const data = yaml.load(file) as any;
    const decrypted = decryptAddressesObj(data, password);
    res.json(decrypted);
  } catch (err: any) {
    // Decryption failure typically means wrong password
    if (err.code === 'ERR_OSSL_BAD_DECRYPT' || err.message?.includes('bad decrypt') || err.message?.includes('wrong final block')) {
      return res.status(401).json({ error: 'Incorrect password.' });
    }
    res.status(500).json({ error: err.message });
  }
});

// Fetch balances for all addresses from REST Gateway
app.get('/api/addresses/balances', async (_req, res) => {
  const addressPath = path.join(TARGET_DIR, 'addresses.yml');
  try {
    if (!fs.existsSync(addressPath)) {
      return res.status(404).json({ error: 'Addresses file not found.' });
    }
    const file = fs.readFileSync(addressPath, 'utf8');
    const data = yaml.load(file) as any;

    // Collect all addresses from the structure
    const addressList: { label: string; address: string }[] = [];

    // nemesisSigner
    if (data.nemesisSigner?.address) {
      addressList.push({ label: 'nemesisSigner', address: data.nemesisSigner.address });
    }

    // nodes
    if (Array.isArray(data.nodes)) {
      data.nodes.forEach((node: any, ni: number) => {
        const nodeName = node.name || `node${ni}`;
        for (const keyType of ['main', 'transport', 'remote', 'vrf']) {
          if (node[keyType]?.address) {
            addressList.push({ label: `${nodeName}.${keyType}`, address: node[keyType].address });
          }
        }
      });
    }

    // mosaics
    if (Array.isArray(data.mosaics)) {
      data.mosaics.forEach((mosaic: any) => {
        const mosaicLabel = mosaic.name || mosaic.id || 'mosaic';
        if (Array.isArray(mosaic.accounts)) {
          mosaic.accounts.forEach((acc: any, ai: number) => {
            if (acc.address) {
              addressList.push({ label: `${mosaicLabel}[${ai}]`, address: acc.address });
            }
          });
        }
      });
    }

    // Fetch balances from REST gateway
    const restUrl = `http://${NODE_REST_HOST}:${NODE_REST_PORT}`;
    const balances: Record<string, { mosaics: any[]; publicKey: string; importance: string } | { error: string }> = {};

    await Promise.all(
      addressList.map(async ({ address }) => {
        try {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 5000);
          const r = await fetch(`${restUrl}/accounts/${address}`, { signal: controller.signal });
          clearTimeout(timeout);
          if (r.ok) {
            const body = await r.json() as any;
            balances[address] = {
              mosaics: body.account?.mosaics || [],
              publicKey: body.account?.publicKey || '',
              importance: body.account?.importance || '0',
            };
          } else {
            balances[address] = { error: `HTTP ${r.status}` };
          }
        } catch {
          balances[address] = { error: 'REST gateway unreachable' };
        }
      }),
    );

    res.json({ addresses: addressList, balances });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// =============================================================================
// Docker environment detection
// =============================================================================

/**
 * Detect whether Docker is running via Docker Desktop (Windows/Mac) or natively
 * on Linux.  Docker Desktop runs containers inside a WSL2/HyperKit VM, which
 * means network_mode:host exposes ports only inside the VM — NOT on the LAN.
 * This endpoint lets the UI warn users before they enable Docker Host Mode.
 */
let _dockerEnvCache: { isDockerDesktop: boolean; os: string } | null = null;

function detectDockerDesktop(): { isDockerDesktop: boolean; os: string } {
  if (_dockerEnvCache) return _dockerEnvCache;
  try {
    const info = execSync('docker info --format "{{.OperatingSystem}}|||{{.OSType}}|||{{.Name}}"', {
      encoding: 'utf-8',
      timeout: 10_000,
    }).trim();
    const [operatingSystem = '', , hostName = ''] = info.split('|||');
    // Docker Desktop signatures:
    //   OperatingSystem contains "Docker Desktop"
    //   Hostname is "docker-desktop" (WSL2 backend)
    const isDD =
      /docker desktop/i.test(operatingSystem) ||
      /docker-desktop/i.test(hostName);
    _dockerEnvCache = { isDockerDesktop: isDD, os: operatingSystem };
  } catch {
    _dockerEnvCache = { isDockerDesktop: false, os: 'unknown' };
  }
  return _dockerEnvCache;
}

app.get('/api/docker-env', (_req, res) => {
  res.json(detectDockerDesktop());
});

// =============================================================================
// Network status endpoint
// =============================================================================

// networkStatus lives in memory, so it drifts from reality when containers
// are started/stopped outside this API (manual docker compose, node crash,
// crash recovery followed by an external start).  Reconcile the two steady
// states against the actual container state on poll; transitional states
// ('starting' / 'stopping') belong to an in-flight command and are left alone.
let lastStateReconcileAt = 0;
app.get('/api/status', (_req, res) => {
  const now = Date.now();
  if (
    !isStartSequenceInFlight
    && (networkStatus.state === 'stopped' || networkStatus.state === 'running')
    && now - lastStateReconcileAt > 4_000
  ) {
    lastStateReconcileAt = now;
    const actual = areNodeContainersRunning() ? 'running' : 'stopped';
    if (networkStatus.state !== actual) {
      networkStatus.state = actual;
      networkStatus.lastCommand = '(reconciled with container state)';
      networkStatus.lastCommandTime = new Date().toISOString();
      broadcastStatus();
    }
  }
  res.json(networkStatus);
});

// Node health endpoint (cached from periodic polling)
app.get('/api/node-health', (_req, res) => {
  res.json(nodeHealth);
});

// Force a health re-check
app.post('/api/node-health/refresh', async (_req, res) => {
  await pollNodeHealth();
  broadcast('NODE_HEALTH', nodeHealth);
  res.json(nodeHealth);
});

// =============================================================================
// Node statistics endpoint — aggregates chain/node/peers info from REST gateway
// =============================================================================
// Resolve the network currency (name / mosaic ID / divisibility) for display.
// Custom networks define it via baseNamespace + nemesis.mosaics[0]; official
// networks are fixed to symbol.xym.  Works whether the node is running or not.
// `harvest` is non-null only in dual-currency mode (a 2nd nemesis mosaic
// exists, e.g. cat.harvest) — in single-currency mode and on official
// networks the harvesting mosaic equals the currency and is not repeated.
interface CurrencyDisplayInfo { name: string; mosaicId: string; divisibility: number }
function resolveCurrencyInfo(): { currency: CurrencyDisplayInfo; harvest: CurrencyDisplayInfo | null } {
  try {
    if (fs.existsSync(UI_META_PATH)) {
      const meta = parseJsonFile(UI_META_PATH);
      if (meta.preset === 'mainnet' || meta.preset === 'testnet') {
        return {
          currency: {
            name: 'symbol.xym',
            mosaicId: meta.preset === 'mainnet' ? "0x6BED'913F'A202'23F8" : "0x72C0'212E'67A0'8BCE",
            divisibility: 6,
          },
          harvest: null,
        };
      }
    }
  } catch { /* fall through to preset-based resolution */ }

  const currency: CurrencyDisplayInfo = { name: '', mosaicId: '', divisibility: 6 };
  let harvest: CurrencyDisplayInfo | null = null;
  try {
    const doc = yaml.load(fs.readFileSync(PRESET_PATH, 'utf-8')) as Record<string, unknown>;
    const base = String(doc?.baseNamespace ?? 'cat');
    const mosaics = (doc?.nemesis as Record<string, unknown> | undefined)?.mosaics as Array<Record<string, unknown>> | undefined;
    currency.name = `${base}.${String(mosaics?.[0]?.name ?? 'currency')}`;
    if (mosaics?.[0]?.divisibility != null) currency.divisibility = Number(mosaics[0].divisibility);
    if (mosaics && mosaics.length >= 2) {
      harvest = {
        name: `${base}.${String(mosaics[1].name ?? 'harvest')}`,
        mosaicId: '',
        divisibility: mosaics[1].divisibility != null ? Number(mosaics[1].divisibility) : 3,
      };
    }
    const chain = (doc?.networkProperties as Record<string, unknown> | undefined)?.chain as Record<string, unknown> | undefined;
    if (chain?.currencyMosaicId) currency.mosaicId = String(chain.currencyMosaicId);
    if (harvest && chain?.harvestingMosaicId) harvest.mosaicId = String(chain.harvestingMosaicId);
  } catch { /* preset not written yet */ }

  // Generated config is authoritative for the mosaic IDs (bootstrap computes
  // them at nemesis generation; the preset copy may lag behind).
  try {
    const nodesDir = path.join(TARGET_DIR, 'nodes');
    if (fs.existsSync(nodesDir)) {
      for (const d of fs.readdirSync(nodesDir)) {
        const cfg = path.join(nodesDir, d, 'server-config', 'resources', 'config-network.properties');
        if (!fs.existsSync(cfg)) continue;
        const content = fs.readFileSync(cfg, 'utf-8');
        const mc = content.match(/^currencyMosaicId[ \t]*=[ \t]*(\S+)/m);
        if (mc && mc[1].trim()) currency.mosaicId = mc[1].trim();
        const mh = content.match(/^harvestingMosaicId[ \t]*=[ \t]*(\S+)/m);
        if (harvest && mh && mh[1].trim()) harvest.mosaicId = mh[1].trim();
        break;
      }
    }
  } catch { /* keep preset values */ }
  return { currency, harvest };
}

app.get('/api/node-stats', async (_req, res) => {
  const base = `http://${NODE_REST_HOST}:${NODE_REST_PORT}`;
  const timeout = 5000;

  const safeFetch = async (path: string) => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      const r = await fetch(`${base}${path}`, { signal: controller.signal });
      clearTimeout(timer);
      if (!r.ok) return null;
      return await r.json();
    } catch {
      return null;
    }
  };

  const [chainInfo, nodeInfo, nodePeers, nodeHealth_, nodeServer] = await Promise.all([
    safeFetch('/chain/info'),
    safeFetch('/node/info'),
    safeFetch('/node/peers'),
    safeFetch('/node/health'),
    safeFetch('/node/server'),
  ]);

  const currencyInfo = resolveCurrencyInfo();
  const stats: Record<string, unknown> = {
    available: !!(chainInfo || nodeInfo),
    timestamp: new Date().toISOString(),
    // Included even when the node is down so the user can confirm the
    // configured currency before starting a custom network.
    currency: currencyInfo.currency,
    harvest: currencyInfo.harvest,
  };

  if (chainInfo) {
    stats.chain = {
      height: chainInfo.height ?? null,
      scoreHigh: chainInfo.scoreHigh ?? null,
      scoreLow: chainInfo.scoreLow ?? null,
      latestFinalizedBlock: chainInfo.latestFinalizedBlock ?? null,
    };
  }

  if (nodeInfo) {
    stats.node = {
      version: nodeInfo.version != null ? String(nodeInfo.version) : null,
      publicKey: nodeInfo.publicKey ?? null,
      networkGenerationHashSeed: nodeInfo.networkGenerationHashSeed ?? null,
      roles: nodeInfo.roles ?? null,
      port: nodeInfo.port ?? null,
      networkIdentifier: nodeInfo.networkIdentifier ?? null,
      friendlyName: nodeInfo.friendlyName ?? null,
      host: nodeInfo.host ?? null,
      nodePublicKey: nodeInfo.nodePublicKey ?? null,
    };
  }

  if (nodePeers) {
    const peers = Array.isArray(nodePeers) ? nodePeers : [];
    stats.peers = {
      count: peers.length,
      list: peers.map((p: Record<string, unknown>) => ({
        publicKey: p.publicKey ?? '',
        host: p.host ?? '',
        friendlyName: p.friendlyName ?? '',
        version: p.version != null ? String(p.version) : '',
        roles: p.roles ?? 0,
      })),
    };
  }

  if (nodeHealth_) {
    stats.health = {
      apiNode: nodeHealth_.status?.apiNode ?? 'unknown',
      db: nodeHealth_.status?.db ?? 'unknown',
    };
  }

  if (nodeServer) {
    stats.server = {
      serverInfo: nodeServer.serverInfo ?? null,
    };
  }

  res.json(stats);
});

// =============================================================================
// Explorer: nodeWatch-compatible proxy for private/custom networks
// =============================================================================
// The bootarou/explorer-smd frontend requires nodeWatch API for node discovery.
// Private/custom networks don't have a nodeWatch instance, so we provide a
// compatible proxy that returns the local REST gateway info.

/**
 * Build a single nodeWatch-format entry from the local REST gateway.
 * @param requestHost - the Host header from the incoming HTTP request
 *   (e.g. "192.168.1.10:4000" or "localhost:4000").
 *   The returned `endpoint` will use this so the Explorer's browser-side
 *   REST/WS connections go back through the same host the user accessed.
 */
async function buildNodeWatchEntry(requestHost?: string, forwardedHost?: string): Promise<Record<string, unknown> | null> {
  const base = `http://${NODE_REST_HOST}:${NODE_REST_PORT}`;
  const timeout = 5000;
  const safeFetch = async (p: string) => {
    try {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), timeout);
      const r = await fetch(`${base}${p}`, { signal: ac.signal });
      clearTimeout(t);
      return r.ok ? await r.json() : null;
    } catch { return null; }
  };

  const [nodeInfo, chainInfo, nodeServer] = await Promise.all([
    safeFetch('/node/info'),
    safeFetch('/chain/info'),
    safeFetch('/node/server'),
  ]);
  if (!nodeInfo) return null;

  const fin = chainInfo?.latestFinalizedBlock;

  // Determine the endpoint URL that the Explorer's browser will use for
  // REST & WebSocket.  When the request was forwarded from the Explorer
  // container's /api/ proxy, x-forwarded-host carries the original browser
  // host (e.g. "192.168.0.31:8090").  We return it as-is so REST/WS calls
  // stay same-origin — the Explorer's server.js proxies them to the manager.
  const mPort = process.env.PORT || 4000;
  let effectiveHost: string;
  if (forwardedHost) {
    effectiveHost = forwardedHost;
  } else {
    effectiveHost = requestHost || `localhost:${mPort}`;
  }
  const endpointUrl = `http://${effectiveHost}`;
  // hostname only (strip port) for the "host" field
  const hostOnly = effectiveHost.replace(/:\d+$/, '');

  return {
    endpoint: endpointUrl,
    mainPublicKey: nodeInfo.publicKey ?? '',
    name: nodeInfo.friendlyName || nodeInfo.host || 'Local Node',
    version: nodeInfo.version != null ? String(nodeInfo.version) : '0',
    roles: nodeInfo.roles ?? 3,
    height: chainInfo?.height ?? '0',
    finalizedEpoch: fin?.finalizationEpoch ?? 0,
    finalizedHash: fin?.hash ?? '',
    finalizedHeight: fin?.height ?? '0',
    finalizedPoint: fin?.finalizationPoint ?? 0,
    host: hostOnly,
    port: nodeInfo.port ?? 7900,
    networkGenerationHashSeed: nodeInfo.networkGenerationHashSeed ?? '',
    restVersion: nodeServer?.serverInfo?.restVersion ?? '',
    isHealthy: true,
    isSslEnabled: true,   // must be true so Explorer includes this node (getAPINodeList filters by isSslEnabled); endpoint starts with http:// so WS will be ws:// not wss://
    geoLocation: null,
  };
}

app.get('/api/explorer-proxy/api/symbol/nodes/api', async (req, res) => {
  const entry = await buildNodeWatchEntry(req.headers.host, req.headers['x-forwarded-host'] as string);
  if (!entry) return res.json([]);
  const entries = [entry];
  // If user configured an external host, add a second entry so
  // the Explorer node list works from both localhost and external IP.
  if (explorerExternalHost) {
    // Use the same port as the primary entry (Explorer port if via proxy, manager port otherwise)
    const primaryPort = (() => { try { return new URL(entry.endpoint as string).port; } catch { return String(process.env.PORT || 4000); } })();
    const extEntry = await buildNodeWatchEntry(`${explorerExternalHost}:${primaryPort}`);
    if (extEntry) {
      extEntry.name = `${extEntry.name} (external)`;
      // Avoid duplicate if the dynamic entry already matches
      if (extEntry.endpoint !== entry.endpoint) entries.push(extEntry);
    }
  }
  res.json(entries);
});

app.get('/api/explorer-proxy/api/symbol/nodes/peer', async (_req, res) => {
  res.json([]);
});

app.get('/api/explorer-proxy/api/symbol/nodes/mainPublicKey/:pk', async (req, res) => {
  const entry = await buildNodeWatchEntry(req.headers.host, req.headers['x-forwarded-host'] as string);
  entry ? res.json(entry) : res.status(404).json({ message: 'Node not found' });
});

app.get('/api/explorer-proxy/api/symbol/nodes/count', async (_req, res) => {
  const count = explorerExternalHost ? 2 : 1;
  res.json([{ date: new Date().toISOString().split('T')[0], count }]);
});

// =============================================================================
// Explorer: compute Symbol namespace ID from fully-qualified name
// =============================================================================
// Algorithm: For each dot-separated part, SHA3-256(parentId_LE8 + utf8(part)),
// take first 8 bytes as uint64 LE, set high bit (bit 63).
function computeNamespaceId(fullyQualifiedName: string): string {
  const parts = fullyQualifiedName.split('.');
  let parentId = BigInt(0);
  for (const part of parts) {
    const hash = crypto.createHash('sha3-256');
    const parentBytes = Buffer.alloc(8);
    parentBytes.writeBigUInt64LE(parentId);
    hash.update(parentBytes);
    hash.update(Buffer.from(part, 'utf-8'));
    const digest = hash.digest();
    let id = digest.readBigUInt64LE(0);
    id = id | BigInt('0x8000000000000000');
    parentId = id;
  }
  return parentId.toString(16).toUpperCase().padStart(16, '0');
}

app.get('/api/explorer/namespace-id', (req, res) => {
  const name = (req.query.name as string || '').trim();
  if (!name) return res.json({ error: 'name parameter required' });
  try {
    const namespaceId = computeNamespaceId(name);
    res.json({ name, namespaceId });
  } catch (err: any) {
    res.json({ error: err.message });
  }
});

// =============================================================================
// Explorer: Docker image build & container lifecycle
// =============================================================================
const EXPLORER_IMAGE = 'symbol-explorer-local';
const EXPLORER_CONTAINER = 'symbol-explorer';
const EXPLORER_REPO = 'https://github.com/bootarou/explorer-smd.git';
const EXPLORER_BRANCH = 'main';
let explorerBuildStatus: 'none' | 'building' | 'built' | 'error' = 'none';
let explorerBuildErrorMessage = '';
/** Network name displayed in the Explorer header (persisted across restarts) */
let explorerNetworkName = '';
/** User-configured external host/IP so Explorer node list works from outside */
let explorerExternalHost = '';

// Detect pre-existing image at startup
(async () => {
  try {
    const { execSync } = await import('child_process');
    const id = execSync(`docker images -q ${EXPLORER_IMAGE}`, { encoding: 'utf-8' }).trim();
    if (id) {
      explorerBuildStatus = 'built';
      explorerBuildErrorMessage = '';
    }
  } catch { /* ignore */ }
})();

app.get('/api/explorer/status', async (_req, res) => {
  try {
    const { execSync } = await import('child_process');
    const imageExists = !!execSync(`docker images -q ${EXPLORER_IMAGE}`, { encoding: 'utf-8' }).trim();
    let containerRunning = false;
    try {
      const s = execSync(
        `docker inspect -f '{{.State.Running}}' ${EXPLORER_CONTAINER} 2>/dev/null`,
        { encoding: 'utf-8' },
      ).trim();
      containerRunning = s === 'true';
    } catch { /* container doesn't exist */ }

    let status = 'not-built';
    if (explorerBuildStatus === 'building') status = 'building';
    else if (explorerBuildStatus === 'error') status = 'error';
    else if (containerRunning) status = 'running';
    else if (imageExists) status = 'stopped';

    res.json({ status, imageExists, containerRunning, error: explorerBuildErrorMessage || undefined });
  } catch (err: any) {
    res.json({ status: 'error', error: err.message });
  }
});

app.post('/api/explorer/build', async (_req, res) => {
  if (explorerBuildStatus === 'building') {
    return res.json({ success: false, error: 'Build already in progress' });
  }
  explorerBuildStatus = 'building';
  explorerBuildErrorMessage = '';
  broadcastLog('[Explorer] Building image from bootarou/explorer-smd (main branch) ...\n');
  broadcast('EXPLORER_STATUS', { status: 'building' });

  // The main branch does not contain a Dockerfile (it's designed for GitHub
  // Pages), so we generate one on the fly that clones the main branch and
  // performs the build inside the container.
  const dockerfile = [
    'FROM node:lts-alpine AS builder',
    'RUN apk add --no-cache python3 make g++ git',
    'ENV NODE_OPTIONS="--dns-result-order=ipv4first --openssl-legacy-provider"',
    'WORKDIR /app',
    `RUN git clone --branch ${EXPLORER_BRANCH} --depth 1 ${EXPLORER_REPO} .`,
    // GitHub Pages uses publicPath '/explorer-smd/' but Docker serves from '/'
    "RUN sed -i \"s|'/explorer-smd/'|'/'|\" vue.config.js",
    // Local dev has no TLS: force ws:// instead of wss:// in httpToWssUrl
    "RUN sed -i \"s|'3000' === url.port ? 'ws:' : 'wss:'|'ws:'|\" src/helper.js",
    'RUN npm install && npm run build && mv dist www',
    // --- Same-origin proxy wrapper ---
    // The original server.js serves static files + /config on port 4000.
    // We rename it, shift to port 4001, and create a thin proxy wrapper on
    // port 4000 that forwards API / REST / WebSocket to symbol-manager
    // while passing everything else (static files, /config) to the original.
    // This keeps the browser on a single origin (e.g. 192.168.0.31:8090)
    // so no CORS issues arise.
    "RUN mv server.js _server.js && sed -i 's/const PORT = 4000/const PORT = 4001/' _server.js",
    // Ensure /config is served as JSON so Axios parses window.globalConfig.
    // Without this, explorer falls back to bundled defaults and can call wrong APIs.
    "RUN sed -i \"s#let mimeType = mime.lookup(fileUrl) || mime.lookup(ext) || 'application/octet-stream';#let mimeType = ('/config' === fileUrl) ? 'application/json' : (mime.lookup(fileUrl) || mime.lookup(ext) || 'application/octet-stream');#\" _server.js",
    `RUN cat > server.js << 'PROXYEOF'
const http=require("http");
const MH=process.env.PROXY_HOST||"symbol-manager";
const MP=+(process.env.PROXY_PORT||4000);
const RH=process.env.REST_HOST||"rest-gateway";
const RP=+(process.env.REST_PORT||3000);
const RE=/^\\\/(ws|node|chain|blocks?|transactions?|transactionStatus|accounts?|mosaics?|namespaces?|metadata|receipts|statements|finalization|network|multisig|restrictions?|lock|secretlock|hashlock)(\\\/|$|\\?)/;
const RE_PROXY=/^\\\/api\\\/explorer-proxy(\\\/|$|\\?)/;
require("./_server");
function normalizePath(url){var n=(url||"").replace(/^\\\/explorer-smd(?=\\\/|$)/,"");return n||"/"}
function px(h,p,q,r,path,x){var o={hostname:h,port:p,path:path,method:q.method,headers:Object.assign({},q.headers,x||{})};var c=http.request(o,function(s){r.writeHead(s.statusCode,s.headers);s.pipe(r)});c.on("error",function(){r.writeHead(502);r.end("Bad Gateway")});q.pipe(c)}
// The SPA router (history mode) uses the same paths as the REST API
// (/blocks/1 is both a page and an endpoint). Browser NAVIGATIONS send
// Accept: text/html and get the SPA; API clients (SPA-internal axios,
// curl, SDKs) do not, and get the REST proxy.
function isHtmlNav(q){return "GET"===q.method&&/text\\\/html/.test(q.headers.accept||"")}
var srv=http.createServer(function(q,r){var u=normalizePath(q.url);RE_PROXY.test(u)?px(MH,MP,q,r,u,{"x-forwarded-host":q.headers.host}):(RE.test(u)&&!isHtmlNav(q))?px(RH,RP,q,r,u):px("127.0.0.1",4001,q,r,u)});
srv.on("upgrade",function(q,s){var u=normalizePath(q.url);var targetHost=RE.test(u)?RH:MH;var targetPort=RE.test(u)?RP:MP;var o={hostname:targetHost,port:targetPort,path:u,method:q.method,headers:q.headers};var p=http.request(o);p.on("upgrade",function(r,ps){var h="HTTP/1.1 101 Switching Protocols\\r\\n";Object.keys(r.headers).forEach(function(k){h+=k+": "+r.headers[k]+"\\r\\n"});h+="\\r\\n";s.write(h);ps.pipe(s);s.pipe(ps)});p.on("error",function(){s.end()});p.end()});
srv.listen(4000);console.log("Explorer proxy on 4000, original on 4001");
PROXYEOF`,
    '',
    'FROM node:lts-alpine AS runner',
    'WORKDIR /app',
    'COPY --from=builder /app /app',
    'EXPOSE 4000',
    'CMD ["npm", "start"]',
  ].join('\n');

  const proc = spawn('docker', ['build', '-t', EXPLORER_IMAGE, '-f', '-', '.'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd: '/tmp',
  });
  // Feed Dockerfile via stdin
  proc.stdin?.write(dockerfile);
  proc.stdin?.end();

  proc.stdout?.on('data', (d: Buffer) => broadcastLog(d.toString()));
  proc.stderr?.on('data', (d: Buffer) => broadcastLog(d.toString()));

  proc.on('close', (code) => {
    if (code === 0) {
      explorerBuildStatus = 'built';
      explorerBuildErrorMessage = '';
      broadcastLog('[Explorer] ✅ Image built successfully!\n');
      broadcast('EXPLORER_STATUS', { status: 'stopped' });
    } else {
      explorerBuildStatus = 'error';
      explorerBuildErrorMessage = `Build failed (${code})`;
      broadcastLog(`[Explorer] ❌ Build failed (exit code ${code})\n`);
      broadcast('EXPLORER_STATUS', { status: 'error', message: `Build failed (${code})` });
    }
  });

  res.json({ success: true, message: 'Build started' });
});

// ---------------------------------------------------------------------------
// Explorer: internal helpers (used by API routes AND automatic restart)
// ---------------------------------------------------------------------------

/** Read namespace & divisibility from custom-preset.yml for Explorer config */
function readExplorerNamespaceFromPreset(): { namespaceName: string; divisibility: string } {
  const defaults = { namespaceName: 'symbol.xym', divisibility: '6' };
  try {
    // Official networks always use symbol.xym — ignore any leftover
    // baseNamespace (e.g. "cat") in custom-preset.yml from a previous
    // custom-network session.
    if (fs.existsSync(UI_META_PATH)) {
      const meta = parseJsonFile(UI_META_PATH);
      if (meta.preset === 'testnet' || meta.preset === 'mainnet') return defaults;
    }
  } catch { /* fall through to preset-based resolution */ }
  try {
    if (!fs.existsSync(PRESET_PATH)) return defaults;
    const content = fs.readFileSync(PRESET_PATH, 'utf-8');
    const doc = yaml.load(content) as Record<string, unknown>;
    const ns = doc?.baseNamespace ? String(doc.baseNamespace) : defaults.namespaceName;
    const nemesis = doc?.nemesis as Record<string, unknown> | undefined;
    const mosaics = nemesis?.mosaics as any[] | undefined;
    const div = mosaics?.[0]?.divisibility != null
      ? String(mosaics[0].divisibility)
      : defaults.divisibility;
    return { namespaceName: ns, divisibility: div };
  } catch {
    return defaults;
  }
}

/** Start (or restart) the Explorer container with the given namespace config */
async function startExplorerContainer(
  namespaceName: string,
  divisibility: string,
  port = 8090,
  networkName = '',
  externalHost = '',
): Promise<void> {
  const { execSync, spawnSync } = await import('child_process');

  // Persist network name for proxy injection (default to baseNamespace)
  explorerNetworkName = networkName || namespaceName.split('.')[0] || '';
  // Persist external host so nodeWatch entries include it
  explorerExternalHost = externalHost;

  const namespaceId = computeNamespaceId(namespaceName);
  broadcastLog(`[Explorer] Namespace: ${namespaceName} → ID: ${namespaceId}\n`);

  // Remove stale container
  try { execSync(`docker rm -f ${EXPLORER_CONTAINER} 2>/dev/null`); } catch { /* ok */ }

  const managerPort = process.env.PORT || 4000;
  const nodeWatchUrl = '/api/explorer-proxy';
  const endpoints = JSON.stringify({ marketData: '', nodeWatch: nodeWatchUrl });
  const networkConfig = JSON.stringify({
    namespaceName,
    namespaceId,
    divisibility: String(divisibility),
  });

  broadcastLog(`[Explorer] Config: nodeWatch=${nodeWatchUrl}, ns=${namespaceName} (${namespaceId}), div=${divisibility}\n`);

  const args = [
    'run', '-d',
    '--name', EXPLORER_CONTAINER,
    '-p', `${port}:4000`,
    '--network', 'docker_default',
    '-e', `apiNodePort=${managerPort}`,
    '-e', `endpoints=${endpoints}`,
    '-e', `networkConfig=${networkConfig}`,
    EXPLORER_IMAGE,
  ];
  const r = spawnSync('docker', args, { encoding: 'utf-8', timeout: 30_000 });
  if (r.status !== 0) throw new Error(r.stderr || 'docker run failed');

  broadcastLog(`[Explorer] ✅ Started on port ${port}\n`);
  broadcast('EXPLORER_STATUS', { status: 'running' });
}

/** Check if the Explorer container is currently running */
function isExplorerRunning(): boolean {
  try {
    const { execSync } = require('child_process');
    const s = execSync(
      `docker inspect -f '{{.State.Running}}' ${EXPLORER_CONTAINER} 2>/dev/null`,
      { encoding: 'utf-8' },
    ).trim();
    return s === 'true';
  } catch {
    return false;
  }
}

/** Stop and remove Explorer container + optionally remove image */
async function cleanupExplorer(removeImage = false): Promise<void> {
  const { execSync } = await import('child_process');
  try {
    execSync(`docker rm -f ${EXPLORER_CONTAINER} 2>/dev/null`);
    broadcastLog('[Explorer] Container removed\n');
  } catch { /* container didn't exist */ }
  if (removeImage) {
    try {
      execSync(`docker rmi ${EXPLORER_IMAGE} 2>/dev/null`);
      explorerBuildStatus = 'none';
      explorerBuildErrorMessage = '';
      broadcastLog('[Explorer] Image removed\n');
    } catch { /* image didn't exist */ }
  }
  broadcast('EXPLORER_STATUS', { status: removeImage ? 'not-built' : 'stopped' });
}

app.post('/api/explorer/start', async (req, res) => {
  try {
    const {
      namespaceName = 'symbol.xym',
      divisibility = '6',
      port = 8090,
      networkName = '',
      externalHost = '',
    } = req.body || {};

    let resolvedNamespaceName = String(namespaceName || 'symbol.xym');
    let resolvedDivisibility = String(divisibility ?? '6');
    let resolvedNetworkName = String(networkName ?? '');

    // For official presets, Explorer must always use the official currency namespace.
    try {
      if (fs.existsSync(UI_META_PATH)) {
        const meta = parseJsonFile(UI_META_PATH);
        const preset = String(meta?.preset ?? '').toLowerCase();
        if (preset === 'testnet' || preset === 'mainnet') {
          resolvedNamespaceName = 'symbol.xym';
          resolvedDivisibility = '6';
          if (!resolvedNetworkName.trim()) resolvedNetworkName = preset;
          broadcastLog(`[Explorer] Public preset (${preset}) detected: forcing namespace=symbol.xym, divisibility=6\n`);
        }
      }
    } catch {
      // ignore metadata parse failures and use request values
    }

    await startExplorerContainer(
      resolvedNamespaceName,
      resolvedDivisibility,
      port,
      resolvedNetworkName,
      String(externalHost ?? ''),
    );
    res.json({ success: true, port });
  } catch (err: any) {
    broadcastLog(`[Explorer] ❌ Start failed: ${err.message}\n`);
    res.json({ success: false, error: err.message });
  }
});

app.post('/api/explorer/stop', async (_req, res) => {
  try {
    const { execSync } = await import('child_process');
    execSync(`docker rm -f ${EXPLORER_CONTAINER} 2>/dev/null`);
    broadcastLog('[Explorer] Stopped.\n');
    broadcast('EXPLORER_STATUS', { status: 'stopped' });
    res.json({ success: true });
  } catch (err: any) {
    res.json({ success: false, error: err.message });
  }
});

// =============================================================================
// Certificate info endpoint — reads TLS cert expiration from PEM files
// =============================================================================
app.get('/api/certificate-info', async (_req, res) => {
  try {
    const { execSync } = await import('child_process');

    /** Helper: read notBefore / notAfter from a PEM file via openssl */
    const readCert = (pemPath: string): {
      exists: boolean;
      notBefore: string | null;
      notAfter: string | null;
      daysRemaining: number | null;
    } => {
      if (!fs.existsSync(pemPath)) {
        return { exists: false, notBefore: null, notAfter: null, daysRemaining: null };
      }
      try {
        const out = execSync(
          `openssl x509 -noout -startdate -enddate -in "${pemPath}"`,
          { encoding: 'utf-8', timeout: 5000 },
        ).trim();
        // Parse: notBefore=Feb 28 13:15:09 2026 GMT  /  notAfter=Mar 10 13:15:09 2027 GMT
        let notBefore: string | null = null;
        let notAfter: string | null = null;
        for (const line of out.split('\n')) {
          const m = line.match(/^(notBefore|notAfter)=(.+)$/);
          if (m) {
            if (m[1] === 'notBefore') notBefore = m[2].trim();
            if (m[1] === 'notAfter') notAfter = m[2].trim();
          }
        }
        let daysRemaining: number | null = null;
        if (notAfter) {
          const expiry = new Date(notAfter).getTime();
          daysRemaining = Math.floor((expiry - Date.now()) / (1000 * 60 * 60 * 24));
        }
        return { exists: true, notBefore, notAfter, daysRemaining };
      } catch {
        return { exists: true, notBefore: null, notAfter: null, daysRemaining: null };
      }
    };

    const nodeCertDir = resolveNodeCertDir(TARGET_DIR);
    const gatewayCertDir = path.join(TARGET_DIR, 'gateways', 'rest-gateway', 'api-node-config', 'cert');

    const nodeCert = readCert(path.join(nodeCertDir, 'node.crt.pem'));
    const caCert = readCert(path.join(nodeCertDir, 'ca.cert.pem'));
    const restNodeCert = readCert(path.join(gatewayCertDir, 'node.crt.pem'));
    const restCaCert = readCert(path.join(gatewayCertDir, 'ca.cert.pem'));

    // Also read preset config values for reference
    let presetNodeDays: number | null = null;
    let presetCaDays: number | null = null;
    try {
      if (fs.existsSync(PRESET_PATH)) {
        const raw = fs.readFileSync(PRESET_PATH, 'utf-8');
        const m1 = raw.match(/nodeCertificateExpirationInDays\s*:\s*(\d+)/);
        const m2 = raw.match(/caCertificateExpirationInDays\s*:\s*(\d+)/);
        if (m1) presetNodeDays = Number(m1[1]);
        if (m2) presetCaDays = Number(m2[1]);
      }
    } catch { /* ignore */ }

    res.json({
      available: nodeCert.exists || caCert.exists,
      renewal: certificateRenewal.status(),
      renewalBusy: certificateRenewal.busy,
      nodeCert,
      caCert,
      restNodeCert,
      restCaCert,
      preset: {
        nodeCertificateExpirationInDays: presetNodeDays,
        caCertificateExpirationInDays: presetCaDays,
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// =============================================================================
// Certificate renewal endpoint
// Stage, validate and switch node/CA/REST certificates with unchanged identity.
// =============================================================================
app.post('/api/certificate-renew', async (req, res) => {
  try {
    const { password, force = false, mode = 'node' } = req.body || {};
    if (typeof password !== 'string' || !password.trim()) {
      return res.status(400).json({ error: 'PASSWORD_REQUIRED' });
    }
    if (!['node', 'ca'].includes(mode) || typeof force !== 'boolean') {
      return res.status(400).json({ error: 'INVALID_RENEWAL_OPTIONS' });
    }
    if (activeProcess || isStartSequenceInFlight || pendingMutations > 1 || backupFiles.busy || localRecovery.busy) {
      return res.status(409).json({ error: 'OPERATION_IN_PROGRESS' });
    }
    if (networkStatus.state !== 'stopped' && networkStatus.state !== 'error') {
      return res.status(409).json({ error: 'NODE_RUNNING' });
    }
    const result = await certificateRenewal.renew(password, mode, force);
    networkStatus.state = 'stopped';
    broadcastStatus();
    res.json(result);
  } catch (err: any) {
    res.status(err instanceof CertificateError ? err.status : 500).json({
      error: err instanceof CertificateError ? err.code : 'CERTIFICATE_RENEWAL_FAILED',
      renewal: certificateRenewal.status(),
    });
  }
});

// =============================================================================
// Storage usage endpoint — returns disk usage for TARGET_DIR
// =============================================================================
app.get('/api/storage', async (_req, res) => {
  try {
    const { execSync } = await import('child_process');

    // Get filesystem-level info via df
    let totalBytes = 0;
    let usedBytes = 0;
    let availBytes = 0;
    try {
      // df --output=size,used,avail -B1 gives bytes
      const dfOut = execSync(`df -B1 --output=size,used,avail "${TARGET_DIR}" 2>/dev/null | tail -1`, {
        encoding: 'utf-8',
        timeout: 5000,
      }).trim();
      const parts = dfOut.split(/\s+/);
      if (parts.length >= 3) {
        totalBytes = Number(parts[0]) || 0;
        usedBytes = Number(parts[1]) || 0;
        availBytes = Number(parts[2]) || 0;
      }
    } catch {
      // fallback: try statvfs-style via Node
      const fsStat = fs.statfsSync(TARGET_DIR);
      totalBytes = fsStat.bsize * fsStat.blocks;
      availBytes = fsStat.bsize * fsStat.bavail;
      usedBytes = totalBytes - availBytes;
    }

    // Get per-directory breakdown via du
    const breakdown: Record<string, number> = {};
    let targetUsedBytes = 0;
    try {
      const duOut = execSync(`du -sb "${TARGET_DIR}"/* 2>/dev/null || true`, {
        encoding: 'utf-8',
        timeout: 10000,
      }).trim();
      for (const line of duOut.split('\n')) {
        const m = line.match(/^(\d+)\s+(.+)$/);
        if (m) {
          const size = Number(m[1]);
          const dir = path.basename(m[2]);
          breakdown[dir] = size;
          targetUsedBytes += size;
        }
      }
    } catch {
      // du not available or empty dir — just report total
    }

    // If du didn't work, try du on the directory itself
    if (targetUsedBytes === 0) {
      try {
        const duTotal = execSync(`du -sb "${TARGET_DIR}" 2>/dev/null | head -1`, {
          encoding: 'utf-8',
          timeout: 10000,
        }).trim();
        const m = duTotal.match(/^(\d+)/);
        if (m) targetUsedBytes = Number(m[1]);
      } catch { /* ignore */ }
    }

    res.json({
      targetDir: TARGET_DIR,
      filesystem: { totalBytes, usedBytes, availBytes },
      target: { usedBytes: targetUsedBytes, breakdown },
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// =============================================================================
// Storage volumes — list available filesystems & change TARGET_DIR
// =============================================================================

/**
 * GET /api/storage/volumes — returns a list of filesystem mount points with
 * total / available space so the user can pick one with enough room.
 */
app.get('/api/storage/volumes', async (_req, res) => {
  try {
    const { execSync } = await import('child_process');
    const dfOut = execSync(
      `df -BG --output=target,fstype,size,avail,pcent 2>/dev/null`,
      { encoding: 'utf-8', timeout: 5000 },
    ).trim();

    const lines = dfOut.split('\n').slice(1); // skip header
    const volumes: Array<{
      mountPoint: string;
      fsType: string;
      totalGB: number;
      availGB: number;
      usedPercent: number;
    }> = [];

    // FS types to skip (virtual / tiny)
    const SKIP_FS = new Set(['tmpfs', 'devtmpfs', 'proc', 'sysfs', 'cgroup', 'cgroup2', 'devpts']);

    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 5) continue;
      const [mount, fsType, sizeStr, availStr, pctStr] = parts;
      if (SKIP_FS.has(fsType)) continue;
      const totalGB = parseInt(sizeStr) || 0;
      const availGB = parseInt(availStr) || 0;
      const usedPercent = parseInt(pctStr) || 0;
      if (totalGB === 0) continue;
      volumes.push({ mountPoint: mount, fsType, totalGB, availGB, usedPercent });
    }

    // De-duplicate: if multiple mounts resolve to the same filesystem (same
    // size+avail), keep the shorter path.
    const seen = new Map<string, typeof volumes[0]>();
    for (const v of volumes) {
      const key = `${v.totalGB}-${v.availGB}`;
      const existing = seen.get(key);
      if (!existing || v.mountPoint.length < existing.mountPoint.length) {
        seen.set(key, v);
      }
    }

    res.json({
      currentTargetDir: TARGET_DIR,
      volumes: [...seen.values()].sort((a, b) => b.availGB - a.availGB),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/storage/target — update SYMBOL_TARGET_DIR in the host .env file.
 * Body: { "targetDir": "/new/path" }
 *
 * - Rejects if the node is not stopped.
 * - If the current TARGET_DIR contains data, rsync it to the new path first.
 * - The .env file is mounted at /app/host-env.  After writing, the user must
 *   restart docker compose for the new mount to take effect.
 */
app.post('/api/storage/target', async (req, res) => {
  try {
    const { targetDir } = req.body;
    if (!targetDir || typeof targetDir !== 'string') {
      return res.status(400).json({ error: 'targetDir is required' });
    }

    // ── Guard: must be stopped ───────────────────────────────────────────
    if (networkStatus.state !== 'stopped' && networkStatus.state !== 'error') {
      return res.status(409).json({
        error: 'NODE_RUNNING',
        message: 'Node must be stopped before changing the storage path.',
      });
    }

    const cleanPath = path.resolve(targetDir); // normalise

    // Don't allow changing to the same path
    if (cleanPath === path.resolve(TARGET_DIR)) {
      return res.status(400).json({ error: 'SAME_PATH', message: 'New path is the same as current.' });
    }

    // ── Guard: reject dangerous system paths ──────────────────────────────
    const FORBIDDEN_PATHS = ['/', '/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/proc', '/run', '/sbin', '/sys', '/tmp', '/usr', '/var/run'];
    if (FORBIDDEN_PATHS.includes(cleanPath)) {
      return res.status(400).json({
        error: 'FORBIDDEN_PATH',
        message: `Cannot use system path "${cleanPath}" as storage directory.`,
      });
    }

    // ── Ensure destination exists ────────────────────────────────────────
    try {
      if (!fs.existsSync(cleanPath)) {
        fs.mkdirSync(cleanPath, { recursive: true });
      }
    } catch { /* may fail for unmounted paths */ }

    // ── Copy existing data if any ────────────────────────────────────────
    let dataCopied = false;
    const oldDir = path.resolve(TARGET_DIR);
    const hasData = fs.existsSync(oldDir) && fs.readdirSync(oldDir).length > 0;
    if (hasData) {
      try {
        const { execSync } = await import('child_process');
        // Use cp -a for atomic copy with attributes; rsync may not be installed
        // in all images. Trailing / on source ensures contents are copied, not dir itself.
        const cmd = `cp -a "${oldDir}/." "${cleanPath}/"`;
        broadcast('TERMINAL', `[storage] Copying data: ${oldDir} → ${cleanPath} ...`);
        execSync(cmd, { timeout: 600_000, stdio: 'pipe' });
        broadcast('TERMINAL', `[storage] Data copy complete.`);
        dataCopied = true;
      } catch (cpErr: any) {
        broadcast('TERMINAL', `[storage] Copy failed: ${cpErr.message}`);
        return res.status(500).json({
          error: 'COPY_FAILED',
          message: `Data copy failed: ${cpErr.message}`,
        });
      }
    }

    // ── Update .env ──────────────────────────────────────────────────────
    const hostEnvPath = '/app/host-env';
    const fallbackPath = path.join(SHARED_DIR, '.env.local');
    let writtenTo = '';
    const envContent = `# Auto-generated by Symbol Manager UI\nSYMBOL_TARGET_DIR=${cleanPath}\n`;

    if (fs.existsSync(hostEnvPath)) {
      let existing = fs.readFileSync(hostEnvPath, 'utf-8');
      if (/^SYMBOL_TARGET_DIR=/m.test(existing)) {
        existing = existing.replace(/^SYMBOL_TARGET_DIR=.*/m, `SYMBOL_TARGET_DIR=${cleanPath}`);
      } else {
        existing = existing.trimEnd() + `\nSYMBOL_TARGET_DIR=${cleanPath}\n`;
      }
      fs.writeFileSync(hostEnvPath, existing, 'utf-8');
      writtenTo = 'host-env';
    } else {
      fs.writeFileSync(fallbackPath, envContent, 'utf-8');
      writtenTo = 'shared';
    }

    res.json({
      success: true,
      writtenTo,
      dataCopied,
      newTargetDir: cleanPath,
      message: 'SYMBOL_TARGET_DIR updated. Please restart docker compose to apply.',
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// =============================================================================
// Docker Image Management — list, export (docker save), import (docker load)
// =============================================================================

/**
 * DELETE /api/storage/directory — remove an unused data directory.
 * Body: { "dirPath": "/opt/old-data" }
 *
 * Safety guards:
 * - Must be under /opt/ (not system dirs)
 * - Cannot delete the current TARGET_DIR
 * - Node must be stopped
 */
app.delete('/api/storage/directory', async (req, res) => {
  try {
    const { dirPath } = req.body;
    if (!dirPath || typeof dirPath !== 'string') {
      return res.status(400).json({ error: 'dirPath is required' });
    }

    const cleanPath = path.resolve(dirPath);

    // Guard: node must be stopped
    if (networkStatus.state !== 'stopped' && networkStatus.state !== 'error') {
      return res.status(409).json({
        error: 'NODE_RUNNING',
        message: 'Node must be stopped before deleting directories.',
      });
    }

    // Guard: must be under /opt/ to prevent system damage
    if (!cleanPath.startsWith('/opt/') || cleanPath === '/opt') {
      return res.status(400).json({
        error: 'FORBIDDEN_PATH',
        message: `Only directories under /opt/ can be deleted. Got: ${cleanPath}`,
      });
    }

    // Guard: cannot delete current target
    if (cleanPath === path.resolve(TARGET_DIR)) {
      return res.status(400).json({
        error: 'IS_CURRENT',
        message: 'Cannot delete the currently active storage directory.',
      });
    }

    // Guard: path must exist
    if (!fs.existsSync(cleanPath)) {
      return res.status(404).json({ error: 'NOT_FOUND', message: `Path does not exist: ${cleanPath}` });
    }

    // Perform recursive delete
    const { execSync } = await import('child_process');
    broadcast('TERMINAL', `[storage] Deleting directory: ${cleanPath} ...`);
    execSync(`rm -rf "${cleanPath}"`, { timeout: 120_000, stdio: 'pipe' });
    broadcast('TERMINAL', `[storage] Directory deleted: ${cleanPath}`);

    res.json({ success: true, deleted: cleanPath });
  } catch (err: any) {
    broadcast('TERMINAL', `[storage] Delete failed: ${err.message}`);
    res.status(500).json({ error: 'DELETE_FAILED', message: err.message });
  }
});

/**
 * GET /api/images — list Symbol-related Docker images on the host.
 */
app.get('/api/images', async (_req, res) => {
  try {
    const { execSync } = await import('child_process');
    const raw = execSync(
      `docker images --format '{{.Repository}}\t{{.Tag}}\t{{.Size}}\t{{.ID}}\t{{.CreatedSince}}'`,
      { encoding: 'utf-8', timeout: 15_000 },
    ).trim();

    const images = raw
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [repository, tag, size, id, created] = line.split('\t');
        return { repository, tag, size, id: id?.slice(0, 12), created, fullName: `${repository}:${tag}` };
      })
      .filter(
        (img) =>
          img.repository.includes('symbol') ||
          img.repository.includes('catapult') ||
          img.repository.includes('mongo') ||
          img.repository === EXPLORER_IMAGE,
      );

    res.json({ images });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/images/export?image=repo:tag — stream `docker save` as a .tar download.
 * Images are 1-2 GB — streamed directly without temp files.
 */
app.get('/api/images/export', (req, res) => {
  const image = String(req.query.image || '');
  if (!image) { res.status(400).json({ error: 'image parameter required' }); return; }

  // Basic security: allow only reasonable Docker image names
  if (!/^[\w./_-]+:[\w./_-]+$/.test(image)) {
    res.status(400).json({ error: 'Invalid image name' }); return;
  }

  const safeName = image.replace(/[/:]/g, '_');
  res.setHeader('Content-Type', 'application/x-tar');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}.tar"`);
  res.setHeader('Transfer-Encoding', 'chunked');

  broadcastLog(`[Images] Exporting ${image} ...\n`);

  const cp = spawn('docker', ['save', image], { shell: true });
  cp.stdout.pipe(res);

  cp.stderr.on('data', (d: Buffer) => {
    broadcastLog(`[Images] ${d.toString()}`);
  });

  cp.on('close', (code) => {
    if (code === 0) {
      broadcastLog(`[Images] ✅ Export complete: ${image}\n`);
    } else {
      broadcastLog(`[Images] ❌ Export failed (exit ${code})\n`);
      if (!res.headersSent) res.status(500).end();
    }
  });

  cp.on('error', (err) => {
    broadcastLog(`[Images] ❌ Export error: ${err.message}\n`);
    if (!res.headersSent) res.status(500).end();
  });

  // If client aborts the download, kill the docker save process
  req.on('close', () => { cp.kill(); });
});

/**
 * POST /api/images/import — stream request body (raw .tar) into `docker load`.
 * Send with Content-Type: application/octet-stream.
 * express.json() ignores non-JSON content-types, so req is still a readable stream.
 */
app.post('/api/images/import', (req, res) => {
  broadcastLog('[Images] Importing Docker image from tar...\n');

  const cp = spawn('docker', ['load'], { shell: true });
  let output = '';

  req.pipe(cp.stdin);

  cp.stdout.on('data', (d: Buffer) => {
    output += d.toString();
    broadcastLog(`[Images] ${d.toString()}`);
  });

  cp.stderr.on('data', (d: Buffer) => {
    output += d.toString();
    broadcastLog(`[Images] ${d.toString()}`);
  });

  cp.on('close', (code) => {
    if (code === 0) {
      broadcastLog(`[Images] ✅ Import complete\n`);
      res.json({ success: true, output: output.trim() });
    } else {
      broadcastLog(`[Images] ❌ Import failed\n`);
      res.status(500).json({ error: output.trim() || 'docker load failed' });
    }
  });

  cp.on('error', (err) => {
    broadcastLog(`[Images] ❌ Import error: ${err.message}\n`);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  });
});

// =============================================================================
// Patch: add missing properties that symbol-bootstrap 1.1.10 omits
// =============================================================================

/**
 * Pre-patch symbol-bootstrap mustache templates so that nemgen (which runs
 * inside `symbol-bootstrap config`) sees all required properties.
 * This must be called BEFORE `symbol-bootstrap config`.
 */
function resolveBootstrapTemplateDirs(): string[] {
  const { execSync } = require('child_process') as typeof import('child_process');
  const dirs: string[] = [];
  const seen = new Set<string>();

  const addDir = (dir: string, label: string) => {
    const real = fs.realpathSync(dir);
    if (seen.has(real)) return;
    seen.add(real);
    dirs.push(real);
    broadcastLog(`[Pre-Patch] Template dir (${label}): ${real}\n`);
  };

  // Strategy -1: the install location this image ships (Dockerfile: git clone →
  // /opt/symbol-bootstrap). This is where runBootstrapCommand() executes from, so
  // it is the authoritative template location; the strategies below only matter
  // for images built before the switch to a fixed install path.
  try {
    const candidate = path.join(resolveBootstrapRoot(), 'config', 'node', 'resources');
    if (fs.existsSync(candidate)) addDir(candidate, 'bootstrap install');
  } catch { /* fall through */ }

  // Strategy 0: require.resolve
  try {
    const pkgJson = require.resolve('symbol-bootstrap/package.json');
    const candidate = path.join(path.dirname(pkgJson), 'config', 'node', 'resources');
    if (fs.existsSync(candidate)) addDir(candidate, 'require.resolve');
  } catch { /* fall through */ }

  // Strategy 1: npm root -g (canonical install location — most important)
  try {
    const npmRoot = execSync('npm root -g', { timeout: 5_000, stdio: 'pipe' }).toString().trim();
    const candidate = path.join(npmRoot, 'symbol-bootstrap', 'config', 'node', 'resources');
    if (fs.existsSync(candidate)) addDir(candidate, 'npm root -g');
  } catch { /* fall through */ }

  // Strategy 1b: npx cache — left over from when runBootstrapCommand() could fall
  //   back to `npx symbol-bootstrap`.  Nothing executes from here any more, but a
  //   stale copy is still patched so that an image mid-upgrade cannot end up
  //   running unpatched templates.
  try {
    const homeDir = process.env.HOME || '/root';
    const npxCacheDir = path.join(homeDir, '.npm', '_npx');
    if (fs.existsSync(npxCacheDir)) {
      for (const sub of fs.readdirSync(npxCacheDir)) {
        const candidate = path.join(npxCacheDir, sub, 'node_modules', 'symbol-bootstrap', 'config', 'node', 'resources');
        if (fs.existsSync(candidate)) addDir(candidate, 'npx cache');
      }
    }
  } catch { /* fall through */ }

  // Strategy 2: find ALL config-node.properties.mustache on disk
  //   symbol-bootstrap's JS code may run from the npm cache (git-clone*),
  //   NOT from the global install dir.  We must patch every copy.
  try {
    const found = execSync(
      'find / -path /proc -prune -o -path /sys -prune -o -name "config-node.properties.mustache" -print 2>/dev/null',
      { timeout: 15_000, stdio: 'pipe' }
    ).toString().trim();
    for (const line of found.split('\n')) {
      const f = line.trim();
      if (f) addDir(path.dirname(f), 'find');
    }
  } catch { /* fall through */ }

  // Strategy 3: resolve from `which symbol-bootstrap` binary location
  try {
    const binPath = execSync('which symbol-bootstrap 2>/dev/null || true', { timeout: 5_000, stdio: 'pipe' }).toString().trim();
    if (binPath && fs.existsSync(binPath)) {
      const realBin = fs.realpathSync(binPath);
      const pkgRoot = path.resolve(path.dirname(realBin), '..', '..', 'lib', 'node_modules', 'symbol-bootstrap');
      const candidate = path.join(pkgRoot, 'config', 'node', 'resources');
      if (fs.existsSync(candidate)) addDir(candidate, 'which');
    }
  } catch { /* fall through */ }

  // Fallback
  if (dirs.length === 0) {
    const fallback = '/usr/local/lib/node_modules/symbol-bootstrap/config/node/resources';
    broadcastLog(`[Pre-Patch] Template dir (fallback): ${fallback}\n`);
    dirs.push(fallback);
  }

  return dirs;
}

// Where the Dockerfile installs symbol-bootstrap (git clone → fixed path,
// symlinked into /usr/local/bin). Everything that needs the package - the
// binary, the nemgen mustache templates and the network presets - resolves from
// here, so there is exactly one copy and it is the one the build verified.
function patchCertCaTemplates() {
  const candidates = new Set<string>();
  try {
    const found = execSync(
      'find / -path /proc -prune -o -path /sys -prune -o -name "ca.cnf.mustache" -print 2>/dev/null',
      { timeout: 15_000, stdio: 'pipe' }
    ).toString().trim();
    for (const line of found.split('\n')) {
      const f = line.trim();
      if (f) candidates.add(f);
    }
  } catch { /* best effort */ }

  if (candidates.size === 0) {
    broadcastLog('[Pre-Patch] ⚠️  No ca.cnf.mustache found — CA extension patch skipped\n');
    return;
  }

  for (const file of candidates) {
    try {
      const content = fs.readFileSync(file, 'utf-8');
      if (content.includes('basicConstraints')) {
        broadcastLog(`[Pre-Patch] ✅ ${file} already has CA extensions\n`);
        continue;
      }
      if (!content.includes('[req]') || !content.includes('[dn]')) {
        broadcastLog(`[Pre-Patch] ⚠️  ${file}: unexpected layout — skipping CA extension patch\n`);
        continue;
      }
      const patched = content
        .replace('[req]', '[req]\nx509_extensions = v3_ca')
        .replace(
          '[dn]',
          '[v3_ca]\nbasicConstraints = critical,CA:true\nkeyUsage = critical, keyCertSign, cRLSign\nsubjectKeyIdentifier = hash\n\n[dn]',
        );
      fs.writeFileSync(file, patched, 'utf-8');
      broadcastLog(`[Pre-Patch] ✅ Added CA extensions (basicConstraints CA:true) to ${file}\n`);
    } catch (e: any) {
      broadcastLog(`[Pre-Patch] ⚠️  Could not patch ${file}: ${e.message}\n`);
    }
  }
}

const BOOTSTRAP_BIN = process.env.SYMBOL_BOOTSTRAP_BIN || '/usr/local/bin/symbol-bootstrap';

/**
 * Returns the root directory of the installed symbol-bootstrap package.
 *
 * Resolved from the binary rather than hardcoded, so that a SYMBOL_BOOTSTRAP_BIN
 * override moves the templates and presets with it.
 */
function resolveBootstrapRoot(): string {
  try {
    if (fs.existsSync(BOOTSTRAP_BIN)) {
      // <root>/bin/run, reached through the /usr/local/bin symlink.
      return path.dirname(path.dirname(fs.realpathSync(BOOTSTRAP_BIN)));
    }
  } catch { /* fall through to the default */ }
  return '/opt/symbol-bootstrap';
}

/**
 * Decides which symbol-bootstrap will actually run.
 *
 * There is deliberately no npx fallback.  Falling back to the public registry
 * package meant the launcher could run a different symbol-bootstrap than the one
 * built into the image - a different copy from the one whose templates had just
 * been patched, and potentially a different version than the fork this image is
 * built around.  Failing loudly is the safer outcome: a missing binary means the
 * image is broken and rebuilding it is the fix.
 */
function resolveBootstrapInvocation(): { cmd: string; prefixArgs: string[] } {
  return { cmd: BOOTSTRAP_BIN, prefixArgs: [] };
}

/**
 * Patches the symbol-bootstrap mustache templates in place.
 *
 * Returns the number of template files that were found, so the caller can tell
 * "everything was already correct" apart from "there was nothing to patch".
 */
function patchMustacheTemplates(version: CatapultVersionDef, basePreset?: string): number {
  // Keep version defaults during config generation. Nemgen requires
  // fork_heights.uniqueAggregateTransactionHash to be parseable (non-empty).
  // Official network fork heights are patched later from source node properties.
  const patches = version.configPatches;

  const templateDirs = resolveBootstrapTemplateDirs();

  // The templates are shared by every version. Keys inserted for 1.0.3.11
  // would make nemgen of an older version reject the config, so strip them.
  if (!versionHasVrfForkHeights(version)) {
    for (const templateDir of templateDirs) {
      const templatePath = path.join(templateDir, 'config-network.properties.mustache');
      if (!fs.existsSync(templatePath)) continue;
      const before = fs.readFileSync(templatePath, 'utf-8');
      let content = before;
      for (const key of VRF_FORK_HEIGHT_KEYS)
        content = content.replace(new RegExp(`^\\s*${key}\\s*=.*\\r?\\n?`, 'gm'), '');
      if (content !== before) {
        fs.writeFileSync(templatePath, content, 'utf-8');
        broadcastLog(`[Pre-Patch] Removed 1.0.3.11 VRF fork heights from ${templateDir}/config-network.properties.mustache\n`);
      }
    }
  }
  broadcastLog(`[Pre-Patch] Version: ${version.id}, patches: ${patches.length}, template dirs: ${templateDirs.length}\n`);

  let templatesFound = 0;

  for (const templateDir of templateDirs) {
  for (const patch of patches) {
    const templatePath = path.join(templateDir, patch.file + '.mustache');
    if (!fs.existsSync(templatePath)) {
      broadcastLog(`[Pre-Patch] ⚠️  Template not found: ${templatePath}\n`);
      continue;
    }
    templatesFound++;

    let content = fs.readFileSync(templatePath, 'utf-8');
    let patched = false;

    for (const [key, defaultValue] of Object.entries(patch.props)) {
      // Deterministically repair malformed defaults that break nemgen.
      // Some cached symbol-bootstrap templates contain:
      //   uniqueAggregateTransactionHash =
      // or unresolved mustache placeholders with no concrete value.
      // Normalize these to a concrete non-empty value before presence checks.
      if (key === 'uniqueAggregateTransactionHash' && String(defaultValue).trim()) {
        const malformedLineRegex = new RegExp(
          `^(\\s*${key}\\s*=)\\s*(?:\\{\\{[^\\n]*\\}\\})?\\s*$`,
          'm'
        );
        if (malformedLineRegex.test(content)) {
          content = content.replace(malformedLineRegex, `$1 ${defaultValue}`);
          patched = true;
          broadcastLog(`[Pre-Patch]    ${key}: repaired malformed/empty template value -> ${defaultValue}\n`);
        }
      }

      // Check if key already exists OUTSIDE of mustache conditional blocks.
      // Keys inside {{#...}}...{{/...}} blocks may not be rendered, so we
      // must not treat them as "already present".
      const unconditional = content.replace(/\{\{#[^}]+\}\}[\s\S]*?\{\{\/[^}]+\}\}/g, '');
      const keyRegex = new RegExp(`^\\s*${key}\\s*=`, 'm');
      if (keyRegex.test(unconditional)) {
        // Repair stale template pollution like `uniqueAggregateTransactionHash =`
        // (empty value), which makes nemgen fail with property_malformed_error.
        const emptyLineRegex = new RegExp(`^(\\s*${key}\\s*=)\\s*$`, 'm');
        if (String(defaultValue).trim() && emptyLineRegex.test(content)) {
          content = content.replace(emptyLineRegex, `$1 ${defaultValue}`);
          patched = true;
        }
        continue;
      }

      // Find the section and insert at the end of it (before next section)
      const sectionIdx = content.indexOf(patch.section);
      if (sectionIdx === -1) continue;

      // Find the next real section header or mustache conditional block start
      // after the target section — insert before whichever comes first.
      const afterSection = content.slice(sectionIdx);
      const nextRealSection = afterSection.search(/\n\[(?![{#/])/);
      const nextMustacheBlock = afterSection.search(/\n\{\{#/);
      let nextBoundary: number;
      if (nextRealSection === -1 && nextMustacheBlock === -1) {
        nextBoundary = -1;
      } else if (nextRealSection === -1) {
        nextBoundary = nextMustacheBlock;
      } else if (nextMustacheBlock === -1) {
        nextBoundary = nextRealSection;
      } else {
        nextBoundary = Math.min(nextRealSection, nextMustacheBlock);
      }
      const insertPos = nextBoundary !== -1
        ? sectionIdx + nextBoundary
        : content.length;

      content =
        content.slice(0, insertPos).trimEnd() +
        `\n${key} = ${defaultValue}\n` +
        (nextBoundary !== -1 ? '\n' : '') +
        content.slice(insertPos).trimStart();
      patched = true;
    }

    // Repair broken mustache block markers in cached templates.
    // If the opening guard tag is missing, symbol-bootstrap fails with
    // "Unknown error rendering template" parse errors.
    if (patch.file === 'config-network.properties') {
      const treasuryOpen = '{{#treasuryReissuanceTransactionSignatures_has_items}}';
      const treasuryClose = '{{/treasuryReissuanceTransactionSignatures_has_items}}';
      if (!content.includes(treasuryOpen) && content.includes(treasuryClose)) {
        const before = content;
        content = content.replace(
          /(\n\s*\[treasury_reissuance_transaction_signatures\]\s*\n)/,
          `\n${treasuryOpen}$1`
        );
        if (content !== before) {
          patched = true;
          broadcastLog('[Pre-Patch]    repaired missing treasuryReissuanceTransactionSignatures_has_items open tag\n');
        }
      }
    }

    if (patched) {
      fs.writeFileSync(templatePath, content, 'utf-8');
      broadcastLog(`[Pre-Patch] ✅ Patched: ${templateDir}/${patch.file}.mustache (${patch.section})\n`);
      // Verify the patch was written correctly
      const verify = fs.readFileSync(templatePath, 'utf-8');
      for (const key of Object.keys(patch.props)) {
        const ok = new RegExp(`^\\s*${key}\\s*=`, 'm').test(verify);
        broadcastLog(`[Pre-Patch]    ${key}: ${ok ? '✅ present' : '❌ MISSING'}\n`);
      }
    } else {
      broadcastLog(`[Pre-Patch] ✅ ${templateDir}/${patch.file}.mustache already OK\n`);
    }
  }
  } // end for templateDirs

  return templatesFound;
}

/**
 * Single-currency mode: patch BOTH the base preset and the mustache template
 * so that only ONE mosaic exists and harvestingMosaicId = currencyMosaicId.
 *
 * Problem: symbol-bootstrap's _.merge() merges arrays by INDEX, so the base
 * preset's 2nd mosaic ("harvest") always survives even when the user defines
 * only 1 mosaic.  AddressesService then sees mosaics.length > 1 and generates
 * a separate harvestingMosaicId (nonce=1), which gets baked into the nemesis
 * block.  Post-hoc config patching cannot undo that.
 *
 * Fix (two-pronged):
 *  A. Trim the base preset's mosaics array to 1 element BEFORE config runs.
 *     This makes _.merge() produce only the user's single mosaic.
 *     AddressesService sees mosaics.length === 1 and sets
 *     harvestingMosaicId = currencyMosaicId automatically.
 *  B. Patch the mustache template so that config-network.properties also
 *     outputs harvestingMosaicId = currencyMosaicId (belt-and-suspenders).
 */
function patchMustacheForSingleCurrency(): void {
  // Determine if single-currency mode from custom-preset.yml
  let isSingleCurrency = false;
  try {
    const doc = yaml.load(fs.readFileSync(PRESET_PATH, 'utf-8')) as Record<string, unknown>;
    const nemesis = doc?.nemesis as Record<string, unknown> | undefined;
    const mosaics = nemesis?.mosaics as any[] | undefined;
    isSingleCurrency = Array.isArray(mosaics) && mosaics.length === 1;
  } catch { /* ignore */ }

  const templateDirs = resolveBootstrapTemplateDirs();

  for (const templateDir of templateDirs) {
    // templateDir points to e.g. .../symbol-bootstrap/config/node/resources
    // We need the package root → go up 3 levels from config/node/resources
    const pkgRoot = path.resolve(templateDir, '..', '..', '..');

    // ── Part A: Patch base preset's mosaics array ──
    const basePresetPath = path.join(pkgRoot, 'presets', 'bootstrap', 'network.yml');
    if (fs.existsSync(basePresetPath)) {
      const baseDoc = yaml.load(fs.readFileSync(basePresetPath, 'utf-8')) as Record<string, unknown>;
      const baseNemesis = baseDoc?.nemesis as Record<string, unknown> | undefined;
      const baseMosaics = baseNemesis?.mosaics as any[] | undefined;

      if (isSingleCurrency && baseMosaics && baseMosaics.length > 1) {
        // Trim to 1 mosaic so _.merge() cannot resurrect the 2nd
        baseNemesis!.mosaics = baseMosaics.slice(0, 1);
        fs.writeFileSync(basePresetPath, yaml.dump(baseDoc, { lineWidth: -1 }), 'utf-8');
        broadcastLog(`[Pre-Patch] Single-currency: trimmed base preset mosaics to 1 (was ${baseMosaics.length}) in ${basePresetPath}\n`);
      } else if (!isSingleCurrency && baseMosaics && baseMosaics.length < 2) {
        // Restore default harvest mosaic if switching back to dual-currency
        const defaultHarvest = {
          name: 'harvest',
          divisibility: 3,
          duration: 0,
          supply: 15000000,
          isTransferable: true,
          isSupplyMutable: true,
          isRestrictable: false,
          accounts: 2,
        };
        baseMosaics.push(defaultHarvest);
        fs.writeFileSync(basePresetPath, yaml.dump(baseDoc, { lineWidth: -1 }), 'utf-8');
        broadcastLog(`[Pre-Patch] Restored harvest mosaic in base preset (dual-currency mode) in ${basePresetPath}\n`);
      }
    }

    // ── Part B: Patch mustache template ──
    const templatePath = path.join(templateDir, 'config-network.properties.mustache');
    if (!fs.existsSync(templatePath)) continue;

    let content = fs.readFileSync(templatePath, 'utf-8');

    if (isSingleCurrency) {
      // Replace harvestingMosaicId to use currencyMosaicId value
      const original = 'harvestingMosaicId = {{{toHex harvestingMosaicId}}}';
      const patched  = 'harvestingMosaicId = {{{toHex currencyMosaicId}}}';
      if (content.includes(original)) {
        content = content.replace(original, patched);
        fs.writeFileSync(templatePath, content, 'utf-8');
        broadcastLog(`[Pre-Patch] Single-currency: harvestingMosaicId → currencyMosaicId in ${templatePath}\n`);
      }
    } else {
      // Restore the original template if it was previously patched
      const patched  = 'harvestingMosaicId = {{{toHex currencyMosaicId}}}';
      const original = 'harvestingMosaicId = {{{toHex harvestingMosaicId}}}';
      if (content.includes(patched)) {
        content = content.replace(patched, original);
        fs.writeFileSync(templatePath, content, 'utf-8');
        broadcastLog(`[Pre-Patch] Restored harvestingMosaicId in ${templatePath} (dual-currency mode)\n`);
      }
    }
  } // end for templateDirs
}

/** Describes a set of missing properties to inject into a specific section of a .properties file. */
interface PropertiesPatch {
  file: string;            // e.g. 'config-node.properties'
  section: string;         // e.g. '[cache_database]'
  props: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Catapult version presets — mirrors frontend CATAPULT_VERSIONS
// ---------------------------------------------------------------------------
interface CatapultVersionDef {
  id: string;
  serverImage: string;
  needsOpenSslPatch: boolean;
  configPatches: PropertiesPatch[];
  /**
   * Extra patches applied ONLY to generated config files in the target dir,
   * NEVER to the shared symbol-bootstrap mustache templates (npm/npx caches).
   * Used for CUSTOM_CONFIG_PATCHES: writing custom-only properties into the
   * shared templates would leak them into later official (v2/v3) runs on the
   * same machine, where catapult's strict config parser rejects unknown keys.
   */
  postGenPatches?: PropertiesPatch[];
  /** Properties to REMOVE from config files (e.g. stale props from a previous version run). */
  removeProps?: { file: string; keys: string[] }[];
}

const CATAPULT_VERSIONS: CatapultVersionDef[] = [
  {
    id: 'v3',
    serverImage: 'symbolplatform/symbol-server:gcc-1.0.3.9',
    needsOpenSslPatch: true,
    configPatches: [
      {
        file: 'config-node.properties',
        section: '[cache_database]',
        props: { maxLogFiles: '100', maxLogFileSize: '25MB' },
      },
      {
        file: 'config-network.properties',
        section: '[fork_heights]',
        props: {
          skipSecretLockUniquenessChecks: '',
          skipSecretLockExpirations: '',
          forceSecretLockExpirations: '',
          uniqueAggregateTransactionHash: '0',
        },
      },
    ],
    // nodeEqualityStrategy belongs ONLY in config-network.properties.
    // In some bootstrap versions the broker config template accidentally puts
    // it in config-node.properties too, which makes the broker binary crash
    // with "configuration bag has unexpected number of properties".
    removeProps: [
      {
        file: 'config-node.properties',
        keys: ['nodeEqualityStrategy'],
      },
      {
        // 1.0.3.11+ fork heights; 1.0.3.9 counts [fork_heights] keys strictly.
        file: 'config-network.properties',
        keys: ['strictVrfPublicKeyCheck', 'vrfGammaSubgroupCheck'],
      },
    ],
  },
  {
    id: 'v37',
    serverImage: 'symbolplatform/symbol-server:gcc-1.0.3.7',
    // gcc-1.0.3.7 does not put /usr/catapult/deps on LD_LIBRARY_PATH (only
    // 1.0.3.9 does), so it uses the system OpenSSL and needs no cnf symlink.
    needsOpenSslPatch: false,
    configPatches: [
      {
        file: 'config-node.properties',
        section: '[cache_database]',
        props: { maxLogFiles: '100', maxLogFileSize: '25MB' },
      },
      {
        file: 'config-network.properties',
        section: '[fork_heights]',
        props: {
          skipSecretLockUniquenessChecks: '',
          skipSecretLockExpirations: '',
          forceSecretLockExpirations: '',
        },
      },
    ],
    // gcc-1.0.3.7 knows exactly 6 fork_height props.  uniqueAggregateTransactionHash
    // arrived in 1.0.3.9, so a leftover from a previous 1.0.3.9 run aborts the binary
    // with "configuration bag has unexpected number of properties".
    removeProps: [
      {
        file: 'config-network.properties',
        keys: ['uniqueAggregateTransactionHash', 'strictVrfPublicKeyCheck', 'vrfGammaSubgroupCheck'],
      },
      {
        file: 'config-node.properties',
        keys: ['nodeEqualityStrategy'],
      },
    ],
  },
  {
    id: 'v2',
    serverImage: 'symbolplatform/symbol-server:gcc-1.0.3.6',
    needsOpenSslPatch: false,   // gcc-1.0.3.6 is Ubuntu 22.04 — OpenSSL 3 native
    configPatches: [],          // gcc-1.0.3.6 doesn't need any extra properties
    // Remove stale properties that may have been injected by a previous (1.0.3.7+) run.
    // gcc-1.0.3.6 only knows 3 fork_height props; the extra 3 from 1.0.3.7+ cause segfaults.
    // Also remove cache_database props added by 1.0.3.7+ templates (maxLogFiles, maxLogFileSize).
    removeProps: [
      {
        file: 'config-network.properties',
        keys: [
          'totalVotingBalance', 'treasuryReissuanceEpoch',
          'uniqueAggregateTransactionHash',
          'skipSecretLockUniquenessChecks', 'skipSecretLockExpirations', 'forceSecretLockExpirations',
          'strictVrfPublicKeyCheck', 'vrfGammaSubgroupCheck',
        ],
      },
      {
        file: 'config-node.properties',
        keys: ['maxLogFiles', 'maxLogFileSize'],
      },
    ],
  },
  {
    id: 'v311',
    serverImage: 'symbolplatform/symbol-server:gcc-1.0.3.11',
    // Same layout as 1.0.3.9: /usr/catapult/deps is on LD_LIBRARY_PATH but
    // ships no openssl.cnf, so it needs the cnf symlink.
    needsOpenSslPatch: true,
    configPatches: [
      {
        file: 'config-node.properties',
        section: '[cache_database]',
        props: { maxLogFiles: '100', maxLogFileSize: '25MB' },
      },
      {
        file: 'config-network.properties',
        section: '[fork_heights]',
        props: {
          skipSecretLockUniquenessChecks: '',
          skipSecretLockExpirations: '',
          forceSecretLockExpirations: '',
          uniqueAggregateTransactionHash: '0',
          // Template default so nemgen can load the config for a new private
          // network. applyVrfForkHeights() sets the real per-network value.
          strictVrfPublicKeyCheck: '1',
          vrfGammaSubgroupCheck: '1',
        },
      },
    ],
    removeProps: [
      {
        file: 'config-node.properties',
        keys: ['nodeEqualityStrategy'],
      },
    ],
  },
];

// ---------------------------------------------------------------------------
// Optional custom Catapult version(s) — for testing locally-built server images.
// Enable by setting CUSTOM_SERVER_IMAGE. You can list several, comma-separated,
// to get more than one choice, e.g.:
//   CUSTOM_SERVER_IMAGE=catapult-server-bnl:local,catapult-server-bnl:dev
// Each entry becomes its own version (id custom, custom-2, custom-3, ...).
// They inherit V3's config patches / removeProps. The OpenSSL symlink patch is
// OFF by default so custom-preset.yml keeps the image name verbatim across
// re-runs (the patch path renames the image to symbol-server-patched:*, which
// is not idempotent for non-symbolplatform images). If your image needs the
// /usr/catapult/deps/openssl.cnf symlink, bake it into your Dockerfile, or set
// CUSTOM_NEEDS_OPENSSL_PATCH=true to have the launcher add it (applies to all).
// ---------------------------------------------------------------------------
/**
 * Parse CUSTOM_CONFIG_PATCHES into PropertiesPatch[] — extra properties to
 * inject into generated config files when a custom server image is selected.
 * This makes it easy to test a catapult image that requires a brand-new
 * property without editing the source.
 *
 * Format: one patch per line (or ';'-separated), each:
 *   <file>:[<section>]:<key>=<value>
 * Example (.env):
 *   CUSTOM_CONFIG_PATCHES="config-network.properties:[chain]:chainFinalizationHeight=0"
 * Multiple:
 *   CUSTOM_CONFIG_PATCHES="config-network.properties:[chain]:chainFinalizationHeight=0; config-node.properties:[node]:enableAutoSyncCleanup=true"
 * The section must already exist in the target file (it is the insertion
 * anchor). Entries sharing a file+section are merged. An empty value
 * (e.g. "...:[fork_heights]:someFlag=") writes a valued-less flag line.
 */
function parseCustomConfigPatches(raw: string): PropertiesPatch[] {
  const byFileSection = new Map<string, PropertiesPatch>();
  const entries = raw.split(/[\n;]+/).map((s) => s.trim()).filter(Boolean);
  for (const entry of entries) {
    const m = entry.match(/^([^:]+):(\[[^\]]+\]):([^=]+)=(.*)$/);
    if (!m) {
      console.warn(`[CustomConfig] Ignoring malformed CUSTOM_CONFIG_PATCHES entry: "${entry}" (expected <file>:[<section>]:<key>=<value>)`);
      continue;
    }
    const [, file, section, key, value] = m;
    const mapKey = `${file.trim()}|${section.trim()}`;
    let patch = byFileSection.get(mapKey);
    if (!patch) {
      patch = { file: file.trim(), section: section.trim(), props: {} };
      byFileSection.set(mapKey, patch);
    }
    patch.props[key.trim()] = value.trim();
  }
  const result = [...byFileSection.values()];
  if (result.length > 0) {
    console.log(`[CustomConfig] Loaded ${result.length} extra config patch set(s) from CUSTOM_CONFIG_PATCHES`);
  }
  return result;
}

// Built-in config patches for known BNL server images. Selecting one of these
// images injects its properties automatically — no CUSTOM_CONFIG_PATCHES needed.
// CUSTOM_CONFIG_PATCHES (.env) and the Configuration UI still override per key.
// Ordered most-specific first; the first matching pattern wins.
const BNL_IMAGE_BUILTIN_PATCHES: { pattern: RegExp; patches: PropertiesPatch[] }[] = [
  {
    // chainFinalization + emptyBlockPolicy edition
    // (custom-catapult-chainFinalizationHeight feat-empty-block-policy, e.g. 1.0.3.9-cf1-ebp)
    pattern: /bnl-catapult-server:\S*-ebp(?:-fpg)?$/,
    patches: [{
      file: 'config-network.properties',
      section: '[chain]',
      props: {
        chainFinalizationHeight: '0',
        emptyBlockPolicy: 'normal',
        emptyBlockHeartbeatInterval: '86400s',
      },
    }],
  },
  {
    // chainFinalization edition (custom-catapult-chainFinalizationHeight main, e.g. 1.0.3.9-cf1)
    pattern: /bnl-catapult-server:\S*-cf\d*$/,
    patches: [{
      file: 'config-network.properties',
      section: '[chain]',
      props: { chainFinalizationHeight: '0' },
    }],
  },
];

function builtinPatchesForImage(image: string): PropertiesPatch[] {
  const entry = BNL_IMAGE_BUILTIN_PATCHES.find((e) => e.pattern.test(image));
  return entry ? entry.patches.map((p) => ({ ...p, props: { ...p.props } })) : [];
}

/** Merge \a overrides into a deep copy of \a base (override wins per key). */
function mergePatches(base: PropertiesPatch[], overrides: PropertiesPatch[]): PropertiesPatch[] {
  const merged = base.map((p) => ({ ...p, props: { ...p.props } }));
  for (const o of overrides) {
    let target = merged.find((p) => p.file === o.file && p.section === o.section);
    if (!target) { target = { file: o.file, section: o.section, props: {} }; merged.push(target); }
    Object.assign(target.props, o.props);
  }
  return merged;
}

// Frozen copies of the effective patch defaults (built-in image patches merged
// with env-parsed CUSTOM_CONFIG_PATCHES). The live postGenPatches get their
// values overridden per-start from the Configuration UI (ui-meta
// customConfigValues); these are the fallbacks for unset keys.
const CUSTOM_EXTRA_PATCH_DEFAULTS: PropertiesPatch[] = [];

// The consolidated non-PQC BNL server image (chainFinalization + emptyBlockPolicy)
// is offered by default alongside the official v2/v3 images. Set
// CUSTOM_SERVER_IMAGE to test other images instead (comma-separated), or set it
// to "none" to hide the custom entry entirely. Must match VITE_CUSTOM_SERVER_IMAGE.
const DEFAULT_BNL_SERVER_IMAGE = 'nftdrive/bnl-catapult-server:1.0.3.11-cf1-ebp';

// Earlier BNL images. Existing nodes keep running them, but they are no longer
// offered for new nodes (they lack the official VRF fixes of 1.0.3.11).
const LEGACY_BNL_SERVER_IMAGES = [
  'nftdrive/bnl-catapult-server:1.0.3.9-cf1-ebp',
  'nftdrive/bnl-catapult-server:1.0.3.9-cf1-ebp-fpg',
];
const KNOWN_BNL_SERVER_IMAGES = [DEFAULT_BNL_SERVER_IMAGE, ...LEGACY_BNL_SERVER_IMAGES];

// Catapult 1.0.3.11 added two [fork_heights] keys. Its config loader counts the
// keys strictly, so 1.0.3.11+ refuses to start without them and every older
// image (official 1.0.3.6/7/9, cf1-ebp, cf1-ebp-fpg) refuses to start with them.
const VRF_FORK_HEIGHT_KEYS = ['strictVrfPublicKeyCheck', 'vrfGammaSubgroupCheck'];

/**
 * True for non-PQC BNL images built on catapult 1.0.3.11 or later. PQC images
 * never qualify, whatever their tag: they replace ECVRF with iVRF, so the
 * ECVRF fixes (and their fork-height keys) are not part of them.
 */
function imageHasVrfForkHeights(image: string): boolean {
  if (/pqc/i.test(image)) return false;
  const m = image.match(/bnl-catapult-server(?:-patched)?:(\d+)\.(\d+)\.(\d+)\.(\d+)(?:-|$)/i);
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number);
  return a !== 1 ? a > 1 : b !== 0 ? b > 0 : c !== 3 ? c > 3 : d >= 11;
}

/** VRF fork heights: official values on mainnet/testnet, 1 on BNL private networks. */
function vrfForkHeightsPatch(basePreset = ''): PropertiesPatch {
  const props = basePreset === 'mainnet'
    ? { strictVrfPublicKeyCheck: "5'952'255", vrfGammaSubgroupCheck: "5'967'570" }
    : basePreset === 'testnet'
      ? { strictVrfPublicKeyCheck: "3'888'648", vrfGammaSubgroupCheck: "3'904'683" }
      : { strictVrfPublicKeyCheck: '1', vrfGammaSubgroupCheck: '1' };
  return { file: 'config-network.properties', section: '[fork_heights]', props };
}

function withoutRemovedKeys(removeProps: CatapultVersionDef['removeProps'], keys: string[]) {
  return (removeProps ?? []).map(p => ({ ...p, keys: p.keys.filter(k => !keys.includes(k)) }));
}

/** True when the version's binary requires the VRF fork-height keys. */
function versionHasVrfForkHeights(version: CatapultVersionDef): boolean {
  return [...version.configPatches, ...(version.postGenPatches ?? [])].some(p =>
    p.file === 'config-network.properties' && VRF_FORK_HEIGHT_KEYS.every(k => k in p.props));
}

/**
 * Set the VRF fork heights in every generated config-network.properties
 * (both node roles and the REST gateway copy) to the value of this network,
 * or remove them when the version predates 1.0.3.11. The values are fixed per
 * network, so they are always overwritten: a leftover template default must
 * never reach mainnet/testnet, and an official height must never reach a
 * private network.
 */
function applyVrfForkHeights(targetDir: string, version: CatapultVersionDef, basePreset = ''): void {
  const files: string[] = [];
  const nodesDir = path.join(targetDir, 'nodes');
  if (fs.existsSync(nodesDir)) for (const node of fs.readdirSync(nodesDir))
    for (const role of ['server-config', 'broker-config'])
      files.push(path.join(nodesDir, node, role, 'resources', 'config-network.properties'));
  const gatewaysDir = path.join(targetDir, 'gateways');
  if (fs.existsSync(gatewaysDir)) for (const gw of fs.readdirSync(gatewaysDir))
    files.push(path.join(gatewaysDir, gw, 'api-node-config', 'config-network.properties'));
  const wanted = versionHasVrfForkHeights(version) ? vrfForkHeightsPatch(basePreset).props : null;
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const before = fs.readFileSync(file, 'utf-8');
    let content = before;
    if (wanted) {
      for (const [key, value] of Object.entries(wanted))
        content = upsertIniSectionProperty(content, '[fork_heights]', key, value).content;
    } else {
      for (const key of VRF_FORK_HEIGHT_KEYS)
        content = content.replace(new RegExp(`^\\s*${key}\\s*=.*\\r?\\n?`, 'gm'), '');
    }
    if (content !== before) {
      fs.writeFileSync(file, content, 'utf-8');
      broadcastLog(`[VRF] ${path.relative(targetDir, file)}: ${wanted
        ? Object.entries(wanted).map(([k, v]) => `${k}=${v}`).join(', ') : 'removed VRF fork heights'}\n`);
    }
  }
}

/** Record an automatic version change in the preset and ui-meta so the image, the UI and later starts agree. */
function recordVersionUpgrade(version: CatapultVersionDef): void {
  try {
    if (fs.existsSync(PRESET_PATH)) {
      const doc = yaml.load(fs.readFileSync(PRESET_PATH, 'utf-8')) as Record<string, unknown>;
      for (const key of ['symbolServerImage', 'symbolServerToolsImage'])
        if (key in doc) doc[key] = version.serverImage;
      fs.writeFileSync(PRESET_PATH, yaml.dump(doc, { lineWidth: 120, noRefs: true }), 'utf-8');
    }
    if (fs.existsSync(UI_META_PATH)) {
      const meta = parseJsonFile(UI_META_PATH);
      meta.catapultVersion = version.id;
      for (const key of ['symbolServerImage', 'symbolServerToolsImage'])
        if (key in meta) meta[key] = version.serverImage;
      fs.writeFileSync(UI_META_PATH, JSON.stringify(meta, null, 2), 'utf-8');
    }
  } catch (e: any) {
    broadcastLog(`[resolveVersion] ⚠️  Could not record the change to ${version.serverImage}: ${e.message}\n`);
  }
}

{
  const v3 = CATAPULT_VERSIONS.find((v) => v.id === 'v3')!;
  // Extra properties to append (applied only to custom versions, so official
  // testnet/mainnet runs are never affected).
  const extraPatches = process.env.CUSTOM_CONFIG_PATCHES
    ? parseCustomConfigPatches(process.env.CUSTOM_CONFIG_PATCHES)
    : [];
  const customImages = ((process.env.CUSTOM_SERVER_IMAGE ?? '').trim() || DEFAULT_BNL_SERVER_IMAGE)
    .split(',')
    .map((s) => s.trim())
    .filter((s) => Boolean(s) && 'none' !== s.toLowerCase());

  // per-image patches: built-in defaults for known BNL images, overridden by
  // CUSTOM_CONFIG_PATCHES; the union of all images feeds the UI defaults below
  const patchesByImage = new Map<string, PropertiesPatch[]>();
  for (const image of customImages) {
    const builtin = builtinPatchesForImage(image);
    if (builtin.length > 0)
      console.log(`[CustomConfig] Known BNL image "${image}" — injecting built-in config patches (${builtin.flatMap((p) => Object.keys(p.props)).join(', ')})`);
    patchesByImage.set(image, mergePatches(builtin, extraPatches));
  }
  const allDefaults = [...patchesByImage.values()].reduce((acc, cur) => mergePatches(acc, cur), [] as PropertiesPatch[]);
  CUSTOM_EXTRA_PATCH_DEFAULTS.push(...allDefaults.map((p) => ({ ...p, props: { ...p.props } })));

  // BNL images on 1.0.3.11+ take the 1.0.3.11 template patches: nemgen (run
  // with the server image while creating a network) loads the config rendered
  // from the templates and fails without the VRF fork heights.
  const v311 = CATAPULT_VERSIONS.find((v) => v.id === 'v311')!;
  customImages.forEach((image, i) => {
    const vrf = imageHasVrfForkHeights(image);
    CATAPULT_VERSIONS.push({
      id: i === 0 ? 'custom' : `custom-${i + 1}`,
      serverImage: image,
      needsOpenSslPatch: process.env.CUSTOM_NEEDS_OPENSSL_PATCH === 'true',
      configPatches: vrf ? v311.configPatches : v3.configPatches,
      // postGen only: keeps the extra properties out of the shared mustache
      // templates so official v2/v3 runs on this machine are never affected.
      // The VRF fork heights are fixed (not UI-editable), so they are added
      // after the UI defaults above were collected.
      postGenPatches: [...(patchesByImage.get(image) ?? []), ...(vrf ? [vrfForkHeightsPatch()] : [])],
      removeProps: vrf ? withoutRemovedKeys(v3.removeProps, VRF_FORK_HEIGHT_KEYS) : v3.removeProps,
    });
  });

  // Defensive: make official versions STRIP the custom-only keys from their
  // generated configs (patchGeneratedConfigs removeProps pass). This heals a
  // machine whose bootstrap templates were polluted by an older build that
  // wrote CUSTOM_CONFIG_PATCHES into the shared templates.
  // NOTE: official versions get fresh copied arrays — the custom versions
  // above hold references to the ORIGINAL v3.removeProps and must not see
  // these keys (they would strip the very properties postGenPatches adds).
  if (allDefaults.length > 0) {
    for (const ver of CATAPULT_VERSIONS.filter((v) => v.id === 'v2' || v.id === 'v3')) {
      const merged = (ver.removeProps ?? []).map((r) => ({ file: r.file, keys: [...r.keys] }));
      for (const p of allDefaults) {
        let set = merged.find((r) => r.file === p.file);
        if (!set) { set = { file: p.file, keys: [] }; merged.push(set); }
        for (const k of Object.keys(p.props)) {
          if (!set.keys.includes(k)) set.keys.push(k);
        }
      }
      ver.removeProps = merged;
    }
  }
}

/**
 * Override postGenPatches (CUSTOM_CONFIG_PATCHES) values with user-set values
 * from the Configuration UI, persisted in ui-meta customConfigValues.
 * Empty / missing UI values fall back to the .env defaults.
 */
function mergeCustomConfigMetadata(config: Record<string, unknown>, meta: Record<string, unknown>): Record<string, unknown> {
  const merged = { ...meta, ...config };
  const values = meta.customConfigValues;
  if (values && typeof values === 'object' && !Array.isArray(values)) {
    for (const [key, value] of Object.entries(values)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (merged[key] === undefined) merged[key] = value;
    }
  }
  return merged;
}

function preserveExistingEmptyBlockPolicy(uiVals: Record<string, unknown>): void {
  if (String(uiVals.emptyBlockPolicy ?? '').trim()) return;
  const nodes = path.join(TARGET_DIR, 'nodes');
  if (!fs.existsSync(nodes)) return;
  const policies = new Set<string>();
  for (const node of fs.readdirSync(nodes)) {
    const index = path.join(nodes, node, 'data', 'index.dat');
    if (!fs.existsSync(index)) continue;
    const raw = fs.readFileSync(index);
    if (raw.length !== 8 || raw.readBigUInt64LE() <= 1n) continue;
    for (const role of ['server', 'broker']) {
      const file = path.join(nodes, node, `${role}-config/resources/config-network.properties`);
      if (!fs.existsSync(file)) continue;
      const match = fs.readFileSync(file, 'utf8').match(/^emptyBlockPolicy\s*=\s*(\S+)/m);
      if (match) policies.add(match[1]);
    }
  }
  if (!policies.size) return;
  if (policies.size !== 1 || !['normal', 'heartbeat', 'suppress'].includes([...policies][0]))
    throw new Error('Existing emptyBlockPolicy settings disagree or are invalid. Select the network policy explicitly.');
  uiVals.emptyBlockPolicy = [...policies][0];
  const meta = fs.existsSync(UI_META_PATH) ? parseJsonFile(UI_META_PATH) : {};
  meta.customConfigValues = { ...meta.customConfigValues, ...uiVals };
  fs.writeFileSync(UI_META_PATH, JSON.stringify(meta, null, 2), 'utf8');
}

function applyCustomConfigValueOverrides(ver: CatapultVersionDef): void {
  if (!ver.postGenPatches?.length || CUSTOM_EXTRA_PATCH_DEFAULTS.length === 0) return;
  let uiVals: Record<string, unknown> = {};
  try {
    if (fs.existsSync(UI_META_PATH)) {
      const meta = parseJsonFile(UI_META_PATH);
      if (meta.customConfigValues && typeof meta.customConfigValues === 'object') {
        uiVals = meta.customConfigValues as Record<string, unknown>;
      }
    }
  } catch { /* fall back to env defaults */ }

  if (ver.postGenPatches.some(p => 'emptyBlockPolicy' in p.props))
    preserveExistingEmptyBlockPolicy(uiVals);
  for (const patch of ver.postGenPatches) {
    const defaults = CUSTOM_EXTRA_PATCH_DEFAULTS.find(
      (d) => d.file === patch.file && d.section === patch.section,
    );
    if (!defaults) continue;
    for (const key of Object.keys(defaults.props)) {
      const uiVal = String(uiVals[key] ?? '').trim();
      const effective = uiVal || defaults.props[key];
      if (patch.props[key] !== effective) {
        patch.props[key] = effective;
        broadcastLog(`[CustomConfig] ${patch.file} ${patch.section} ${key} = ${effective}${uiVal ? ' (UI)' : ' (env default)'}\n`);
      }
    }
  }
}

/** Resolve which version def to use from the custom-preset YAML */
function officialNetworkVersion(basePreset: string): CatapultVersionDef | undefined {
  if (basePreset !== 'mainnet' && basePreset !== 'testnet') return;
  const doc = yaml.load(fs.readFileSync(PRESET_PATH, 'utf8')) as Record<string, unknown>;
  const image = String(doc.symbolServerImage ?? 'symbolplatform/symbol-server:gcc-1.0.3.11');
  const official = CATAPULT_VERSIONS.find(v => v.id === 'v311')!;
  if (['symbolplatform/symbol-server:gcc-1.0.3.11', 'symbol-server-patched:gcc-1.0.3.11'].includes(image))
    return structuredClone(official);
  // Both VRF forks are past on mainnet/testnet, so official 1.0.3.9 moves to
  // 1.0.3.11 (same data format; this is the official upgrade path).
  if (['symbolplatform/symbol-server:gcc-1.0.3.9', 'symbol-server-patched:gcc-1.0.3.9'].includes(image)) {
    broadcastLog(`[resolveVersion] ${basePreset}: catapult 1.0.3.9 lacks the VRF fixes active on this network — using ${official.serverImage}\n`);
    recordVersionUpgrade(official);
    return structuredClone(official);
  }
  // The FPG image stays readable for nodes that already use it, but new
  // selections are limited to DEFAULT_BNL_SERVER_IMAGE (see ConfigForm).
  const legacyFpg = 'nftdrive/bnl-catapult-server:1.0.3.9-cf1-ebp-fpg';
  if (image !== DEFAULT_BNL_SERVER_IMAGE && image !== legacyFpg)
    throw new Error(`Unsupported mainnet/testnet server image. Select official 1.0.3.11 or ${DEFAULT_BNL_SERVER_IMAGE}.`);
  const vrf = imageHasVrfForkHeights(image);
  const base = vrf ? official : CATAPULT_VERSIONS.find(v => v.id === 'v3')!;
  if (!vrf)
    broadcastLog(`[Network] ⚠️  ${image} lacks the official VRF fixes (strictVrfPublicKeyCheck / vrfGammaSubgroupCheck), which are active on ${basePreset}. Switch to ${DEFAULT_BNL_SERVER_IMAGE}.\n`);
  const fixedKeys = ['chainFinalizationHeight', 'emptyBlockPolicy', 'emptyBlockHeartbeatInterval', ...(vrf ? VRF_FORK_HEIGHT_KEYS : [])];
  return {
    ...structuredClone(base), id: 'custom-public-bnl', serverImage: image, needsOpenSslPatch: false,
    removeProps: withoutRemovedKeys(base.removeProps, fixedKeys),
    postGenPatches: [{ file: 'config-network.properties', section: '[chain]', props: {
      chainFinalizationHeight: '0', emptyBlockPolicy: 'normal', emptyBlockHeartbeatInterval: '86400s',
    } }, ...(vrf ? [vrfForkHeightsPatch(basePreset)] : [])],
  };
}

function resolveVersion(basePreset = ''): CatapultVersionDef {
  const publicVersion = officialNetworkVersion(basePreset);
  if (publicVersion) return publicVersion;
  const ver = resolveVersionInner();
  applyCustomConfigValueOverrides(ver);
  return ver;
}

function resolveVersionInner(): CatapultVersionDef {
  // Primary: use symbolServerImage from the saved custom-preset.yml.
  // This is always accurate — it is set from the actual image tag chosen
  // during Join or Config, and does not depend on nodeInfo.version parsing.
  try {
    if (fs.existsSync(PRESET_PATH)) {
      const doc = yaml.load(fs.readFileSync(PRESET_PATH, 'utf-8')) as Record<string, unknown>;
      const img = String(doc.symbolServerImage ?? '').toLowerCase();
      broadcastLog(`[resolveVersion] custom-preset symbolServerImage=${img}\n`);

      // Exact full-image match first — required when several custom images
      // share the same tag (e.g. two locally-built images both tagged :local),
      // where the tag-substring heuristic below would be ambiguous.
      // Also match each version's OpenSSL-patched name, so a preset that was
      // rewritten by ensurePatchedImage still resolves to the right version.
      const exact = CATAPULT_VERSIONS.find((v) => {
        const base = v.serverImage.toLowerCase();
        const tag = base.split(':')[1] ?? 'latest';
        const isCustom = v.id === 'custom' || v.id.startsWith('custom-');
        const patched = isCustom
          ? `${base.split(':')[0].replace(/\//g, '-')}-patched:${tag}`
          : `symbol-server-patched:${tag}`;
        return img === base || img === patched;
      });
      if (exact) {
        broadcastLog(`[resolveVersion] Matched from symbolServerImage (exact): ${exact.id}\n`);
        return exact;
      }

      // Keep existing presets on earlier BNL images (cf1-ebp, cf1-ebp-fpg)
      // readable without offering them for new nodes. They are built from V3
      // so the VRF fork-height keys of 1.0.3.11 are stripped, not added.
      const legacyImage = LEGACY_BNL_SERVER_IMAGES.find(l =>
        img === l || img === `nftdrive-bnl-catapult-server-patched:${l.split(':')[1]}`);
      if (legacyImage) {
        const base = CATAPULT_VERSIONS.find(v => v.id === 'v3')!;
        broadcastLog(`[resolveVersion] Legacy BNL image ${legacyImage}; ${DEFAULT_BNL_SERVER_IMAGE} is recommended\n`);
        return { ...structuredClone(base), id: 'custom-legacy-ebp', serverImage: legacyImage,
          needsOpenSslPatch: false, postGenPatches: builtinPatchesForImage(legacyImage),
          removeProps: withoutRemovedKeys(base.removeProps,
            ['chainFinalizationHeight', 'emptyBlockPolicy', 'emptyBlockHeartbeatInterval']),
        };
      }

      for (const ver of CATAPULT_VERSIONS) {
        // 'symbolplatform/symbol-server:gcc-1.0.3.9' から 'gcc-1.0.3.9' を抽出
        const expectedTag = ver.serverImage.split(':')[1]?.toLowerCase();
        // より柔軟にするため、'gcc-1.0.3.9' からさらに '1.0.3.9' だけのバージョン番号も抽出
        const versionNum = expectedTag?.includes('-') ? expectedTag.split('-')[1] : expectedTag;

        if (expectedTag && (img.includes(expectedTag) || (versionNum && img.includes(versionNum)))) {
          broadcastLog(`[resolveVersion] Matched from symbolServerImage: ${ver.id} (tag=${expectedTag})\n`);
          return ver;
        }
      }
    }
  } catch (err) { 
    broadcastLog(`[resolveVersion] Error reading preset: ${err}\n`);
  }

  // Secondary: catapultVersion field in ui-meta.json
  // (can be stale/incorrect if Join detected version as v2 when node.version=0)
  try {
    if (fs.existsSync(UI_META_PATH)) {
      const meta = parseJsonFile(UI_META_PATH);
      broadcastLog(`[resolveVersion] ui-meta catapultVersion=${meta.catapultVersion}\n`);
      const ver = CATAPULT_VERSIONS.find(v => v.id === meta.catapultVersion);
      if (ver) {
        broadcastLog(`[resolveVersion] Matched from ui-meta: ${ver.id}\n`);
        return ver;
      }
    }
  } catch (err) { 
    broadcastLog(`[resolveVersion] Error reading ui-meta: ${err}\n`);
  }

  // Default to V3
  broadcastLog(`[resolveVersion] No match — defaulting to V3\n`);
  return CATAPULT_VERSIONS[0];
}

// ---------------------------------------------------------------------------
// Build patched symbol-server image (OpenSSL symlink fix)
// Called dynamically before config step; reads the actual server image tag.
// ---------------------------------------------------------------------------
async function ensurePatchedImage(version: CatapultVersionDef): Promise<string> {
  if (version.id === 'custom-public-bnl') return version.serverImage;
  if (!version.needsOpenSslPatch) {
    broadcastLog(`[Setup] Version ${version.id}: OpenSSL patch not needed\n`);
    return '';
  }

  const isCustomVersion = version.id === 'custom' || version.id.startsWith('custom-');

  // Read actual symbolServerImage from the preset YAML.
  // For custom versions the env var (version.serverImage) is the source of
  // truth — the preset may hold a stale "*-patched:*" name from a previous
  // run, and there is no way to recover the original custom name from it.
  let baseImage = version.serverImage;
  if (!isCustomVersion) {
    try {
      if (fs.existsSync(PRESET_PATH)) {
        const doc = yaml.load(fs.readFileSync(PRESET_PATH, 'utf-8')) as Record<string, unknown>;
        if (doc.symbolServerImage) baseImage = String(doc.symbolServerImage);
      }
    } catch { /* use version default */ }
  }

  // If the preset already has a patched tag (e.g. from a shared package export),
  // recover the original image name so we can pull it from Docker Hub.
  if (baseImage.startsWith('symbol-server-patched:')) {
    const origTag = baseImage.split(':')[1] ?? 'latest';
    baseImage = `symbolplatform/symbol-server:${origTag}`;
    broadcastLog(`[Setup] Recovered original image from patched tag: ${baseImage}\n`);
    // Also fix the preset YAML so it doesn't keep the patched name
    try {
      const doc = yaml.load(fs.readFileSync(PRESET_PATH, 'utf-8')) as Record<string, unknown>;
      doc.symbolServerImage = baseImage;
      fs.writeFileSync(PRESET_PATH, yaml.dump(doc, { lineWidth: 120, noRefs: true }), 'utf-8');
    } catch { /* best effort */ }
  }

  // Derive patched tag:
  //   "symbolplatform/symbol-server:gcc-1.0.3.9" → "symbol-server-patched:gcc-1.0.3.9"
  //   custom "catapult-server-bnl:local"         → "catapult-server-bnl-patched:local"
  // Custom images keep their own repo name so two customs never collide and
  // the original is always recoverable from version.serverImage (env).
  const tag = baseImage.split(':')[1] ?? 'latest';
  const patchedTag = isCustomVersion
    ? `${baseImage.split(':')[0].replace(/\//g, '-')}-patched:${tag}`
    : `symbol-server-patched:${tag}`;

  broadcastLog(`[Setup] Ensuring patched image: ${patchedTag} (from ${baseImage})\n`);

  // Check if it already exists
  const checkResult = await new Promise<number>((resolve) => {
    const cp = spawn('docker', ['image', 'inspect', patchedTag], { shell: true });
    cp.on('close', (code) => resolve(code ?? 1));
    cp.stdout?.on('data', () => {}); // drain
    cp.stderr?.on('data', () => {}); // drain
  });

  if (checkResult === 0) {
    broadcastLog(`[Setup] Patched image ${patchedTag} already exists\n`);
  } else {
    broadcastLog(`[Setup] Building patched image ${patchedTag} ...\n`);
    // mkdir -p: locally-built custom images may not have /usr/catapult/deps at all
    const dockerfile = `FROM ${baseImage}\nRUN mkdir -p /usr/catapult/deps && ln -sf /etc/ssl/openssl.cnf /usr/catapult/deps/openssl.cnf\n`;

    await new Promise<void>((resolve, reject) => {
      const cp = spawn('docker', ['build', '-t', patchedTag, '-'], {
        shell: true,
      });
      cp.stdin?.write(dockerfile);
      cp.stdin?.end();
      cp.stdout?.on('data', (d: Buffer) => broadcastLog(d.toString()));
      cp.stderr?.on('data', (d: Buffer) => broadcastLog(d.toString()));
      cp.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`docker build exited with code ${code}`));
      });
      cp.on('error', reject);
    });
    broadcastLog(`[Setup] Patched image ${patchedTag} ready\n`);
  }

  // Now rewrite the preset YAML to use the patched image
  try {
    if (fs.existsSync(PRESET_PATH)) {
      const raw = fs.readFileSync(PRESET_PATH, 'utf-8');
      const doc = yaml.load(raw) as Record<string, unknown>;
      doc.symbolServerImage = patchedTag;
      // Also update tools image if it matches the base server image
      if (String(doc.symbolServerToolsImage ?? '') === baseImage) {
        doc.symbolServerToolsImage = patchedTag;
      }
      fs.writeFileSync(PRESET_PATH, yaml.dump(doc, { lineWidth: 120, noRefs: true }), 'utf-8');
      broadcastLog(`[Setup] Updated preset YAML to use ${patchedTag}\n`);
    }
  } catch (e: any) {
    broadcastLog(`[Setup] Warning: could not update preset YAML: ${e.message}\n`);
  }

  return patchedTag;
}

// ---------------------------------------------------------------------------
// Rewrite image names in the generated preset.yml inside the target dir
// so that the subsequent `compose` step picks up the patched image tag.
// ---------------------------------------------------------------------------
function rewriteGeneratedPresetImages(
  targetDir: string,
  version: CatapultVersionDef,
  patchedTag: string,
) {
  const generatedPreset = path.join(targetDir, 'preset.yml');
  if (!fs.existsSync(generatedPreset)) {
    broadcastLog('[Patch] No generated preset.yml found — skipping image rewrite\n');
    return;
  }
  try {
    const raw = fs.readFileSync(generatedPreset, 'utf-8');
    const doc = yaml.load(raw) as Record<string, unknown>;
    const baseImage = version.serverImage;
    let changed = false;

    // Top-level image keys — match both original and previously-patched names
    for (const key of ['symbolServerImage', 'symbolServerToolsImage']) {
      const cur = String(doc[key] ?? '');
      if (cur !== patchedTag && (
        cur === baseImage || KNOWN_BNL_SERVER_IMAGES.includes(cur) ||
        cur.startsWith('symbolplatform/symbol-server:') ||
        cur.includes('-patched:')   // any previously-patched name (official or custom)
      )) {
        doc[key] = patchedTag;
        changed = true;
      }
    }

    // Also patch node-level images inside nodes[].serverImage / brokerImage
    const nodes = doc.nodes as Record<string, unknown>[] | undefined;
    if (Array.isArray(nodes)) {
      for (const node of nodes) {
        for (const imgKey of ['serverImage', 'brokerImage']) {
          const cur = String(node[imgKey] ?? '');
          if (cur !== patchedTag && (
            cur === baseImage || KNOWN_BNL_SERVER_IMAGES.includes(cur) ||
            cur.startsWith('symbolplatform/symbol-server:') ||
            cur.includes('-patched:')   // any previously-patched name (official or custom)
          )) {
            node[imgKey] = patchedTag;
            changed = true;
          }
        }
      }
    }

    if (changed) {
      fs.writeFileSync(generatedPreset, yaml.dump(doc, { lineWidth: 120, noRefs: true }), 'utf-8');
      broadcastLog(`[Patch] Rewrote generated preset.yml images → ${patchedTag}\n`);
    }
  } catch (e: any) {
    broadcastLog(`[Patch] Warning: could not rewrite generated preset.yml: ${e.message}\n`);
  }
}

// ---------------------------------------------------------------------------
// Safety net: rewrite docker-compose.yml if compose still used the wrong image
// ---------------------------------------------------------------------------
function patchDockerComposeImages(
  targetDir: string,
  _version: CatapultVersionDef,
  patchedTag: string,
) {
  const composePath = path.join(targetDir, 'docker', 'docker-compose.yml');
  if (!fs.existsSync(composePath)) return;
  try {
    let content = fs.readFileSync(composePath, 'utf-8');
    let changed = false;

    // Replace ANY symbol-server image (patched or not) with the correct patched tag.
    // This catches both "symbolplatform/symbol-server:gcc-X.X.X.X"
    // and "symbol-server-patched:gcc-X.X.X.X" from previous runs.
    const bnlImages = KNOWN_BNL_SERVER_IMAGES.map(i => i.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|');
    const imageRegex = new RegExp(`image:\\s*(symbolplatform\\/symbol-server:[^\\s]+|symbol-server-patched:[^\\s]+|(?:${bnlImages})(?=\\s|$))`, 'g');
    const newContent = content.replace(imageRegex, (_match, oldImage: string) => {
      if (oldImage !== patchedTag) {
        broadcastLog(`[Patch] docker-compose.yml: ${oldImage} → ${patchedTag}\n`);
        changed = true;
      }
      return `image: ${patchedTag}`;
    });

    // Also fix REST image if needed
    const restDoc = yaml.load(fs.readFileSync(path.join(SHARED_DIR, 'custom-preset.yml'), 'utf-8')) as Record<string, unknown>;
    const desiredRest = String(restDoc.symbolRestImage ?? '');
    if (desiredRest) {
      const restRegex = /image:\s*(symbolplatform\/symbol-rest:[^\s]+)/g;
      const finalContent = newContent.replace(restRegex, (_match, oldRest: string) => {
        if (oldRest !== desiredRest) {
          broadcastLog(`[Patch] docker-compose.yml: ${oldRest} → ${desiredRest}\n`);
          changed = true;
          return `image: ${desiredRest}`;
        }
        return _match;
      });
      if (changed) {
        fs.writeFileSync(composePath, finalContent, 'utf-8');
      }
    } else if (changed) {
      fs.writeFileSync(composePath, newContent, 'utf-8');
    }

    if (!changed) {
      broadcastLog(`[Patch] docker-compose.yml images already correct\n`);
    }
  } catch (e: any) {
    broadcastLog(`[Patch] Warning: could not patch docker-compose.yml: ${e.message}\n`);
  }
}

// ---------------------------------------------------------------------------
// Force-patch docker-compose.yml to match custom-preset.yml images.
// Reads the desired images directly from the user's custom-preset.yml and
// replaces ALL symbol-server / symbol-rest references in docker-compose.yml.
// This is the ultimate safety net — independent of version resolution.
// ---------------------------------------------------------------------------
function forceCorrectDockerComposeImages(targetDir: string) {
  const composePath = path.join(targetDir, 'docker', 'docker-compose.yml');
  if (!fs.existsSync(composePath)) {
    broadcastLog('[Patch] No docker-compose.yml found\n');
    return;
  }

  // Read desired images from custom-preset.yml
  let desiredServer = '';
  let desiredRest = '';
  try {
    const doc = yaml.load(fs.readFileSync(PRESET_PATH, 'utf-8')) as Record<string, unknown>;
    desiredServer = String(doc.symbolServerImage ?? '');
    desiredRest = String(doc.symbolRestImage ?? '');
  } catch {
    broadcastLog('[Patch] Cannot read custom-preset.yml for image names\n');
    return;
  }

  if (!desiredServer) {
    // mainnet/testnet strip symbolServerImage from the preset (the version
    // decides the server image) but keep symbolRestImage, and bootstrap runs
    // without the custom preset there — so the REST image is only applied here.
    // The rest of this function (server image, service renames) is skipped.
    broadcastLog('[Patch] No symbolServerImage in custom-preset.yml\n');
    if (desiredRest) {
      try {
        const before = fs.readFileSync(composePath, 'utf-8');
        const after = before.replace(/image:\s*(symbolplatform\/symbol-rest:[^\s]+)/g, (match, oldRest: string) => {
          if (oldRest === desiredRest) return match;
          broadcastLog(`[Patch] docker-compose.yml: ${oldRest} → ${desiredRest}\n`);
          return `image: ${desiredRest}`;
        });
        if (after !== before) fs.writeFileSync(composePath, after, 'utf-8');
      } catch (e: any) {
        broadcastLog(`[Patch] Warning: could not set the REST image: ${e.message}\n`);
      }
    }
    return;
  }

  broadcastLog(`[Patch] Desired server image: ${desiredServer}\n`);
  broadcastLog(`[Patch] Desired REST image: ${desiredRest}\n`);

  try {
    let content = fs.readFileSync(composePath, 'utf-8');
    let changed = false;

    // Replace any symbol-server image (patched or official) with the desired one
    const serverRegex = /image:\s*(symbolplatform\/symbol-server:[^\s]+|symbol-server-patched:[^\s]+)/g;
    content = content.replace(serverRegex, (_match, oldImage: string) => {
      if (oldImage !== desiredServer) {
        broadcastLog(`[Patch] docker-compose.yml: ${oldImage} → ${desiredServer}\n`);
        changed = true;
      }
      return `image: ${desiredServer}`;
    });

    // Replace REST image
    if (desiredRest) {
      const restRegex = /image:\s*(symbolplatform\/symbol-rest:[^\s]+)/g;
      content = content.replace(restRegex, (_match, oldRest: string) => {
        if (oldRest !== desiredRest) {
          broadcastLog(`[Patch] docker-compose.yml: ${oldRest} → ${desiredRest}\n`);
          changed = true;
        }
        return `image: ${desiredRest}`;
      });
    }

    if (changed) {
      fs.writeFileSync(composePath, content, 'utf-8');
      broadcastLog(`[Patch] docker-compose.yml images corrected ✓\n`);
    } else {
      broadcastLog(`[Patch] docker-compose.yml images already correct ✓\n`);
    }

    // ------------------------------------------------------------------
    // Normalise the api-node container / service name to "api-node-0".
    // symbol-bootstrap may name it "node" (single-node) or "api-node-0"
    // (multi-node). REST gateway's rest.json always targets "api-node-0",
    // so ensure docker-compose also uses that name.
    // ------------------------------------------------------------------
    const doc = yaml.load(content) as Record<string, unknown>;
    const services = (doc as any)?.services ?? {};
    if (services['node'] && !services['api-node-0']) {
      broadcastLog(`[Patch] Renaming docker-compose service "node" → "api-node-0"...\n`);

      // 1. Rename the service key
      content = content.replace(/^(\s{4})node:/m, '$1api-node-0:');
      // 2. Rename container_name: node → api-node-0
      content = content.replace(/container_name:\s*node\b/, 'container_name: api-node-0');
      // 3. Update volumes path: ../nodes/node → ../nodes/api-node-0
      content = content.replace(/\.\.\/nodes\/node/g, '../nodes/api-node-0');
      // 4. Update depends_on references
      content = content.replace(/(depends_on:\s*\n\s+-\s+)node\b/g, '$1api-node-0');

      fs.writeFileSync(composePath, content, 'utf-8');

      // 5. Rename the actual nodes directory on disk
      const oldNodeDir = path.join(targetDir, 'nodes', 'node');
      const newNodeDir = path.join(targetDir, 'nodes', 'api-node-0');
      if (fs.existsSync(oldNodeDir) && !fs.existsSync(newNodeDir)) {
        fs.renameSync(oldNodeDir, newNodeDir);
        broadcastLog(`[Patch] Renamed nodes/node → nodes/api-node-0\n`);
      }

      broadcastLog(`[Patch] docker-compose.yml service name normalised ✓\n`);
    }

    // ------------------------------------------------------------------
    // Patch config-node.properties: host must be 0.0.0.0 (not 127.0.0.1 or localhost)
    // so that REST Gateway (in sibling container, different Docker network)
    // can connect to the node via Docker-to-host networking.
    // ------------------------------------------------------------------
    const nodesDir = path.join(targetDir, 'nodes');
    broadcastLog(`[Patch] Looking for config-node.properties in: ${nodesDir}\n`);
    if (fs.existsSync(nodesDir)) {
      let hostPatched = 0;
      try {
        const items = fs.readdirSync(nodesDir);
        broadcastLog(`[Patch] Found nodes: ${items.join(', ')}\n`);
        for (const nodeName of items) {
          const configPath = path.join(nodesDir, nodeName, 'server-config', 'resources', 'config-node.properties');
          broadcastLog(`[Patch] Checking: ${configPath}\n`);
          if (fs.existsSync(configPath)) {
            let configContent = fs.readFileSync(configPath, 'utf-8');
            const oldContent = configContent;
            // Match both "127.0.0.1" and "localhost" (symbol-bootstrap may use either)
            configContent = configContent.replace(/^host\s*=\s*(127\.0\.0\.1|localhost)\s*$/m, 'host = 0.0.0.0');
            if (configContent !== oldContent) {
              fs.writeFileSync(configPath, configContent, 'utf-8');
              hostPatched++;
              const oldVal = oldContent.match(/^host\s*=\s*(\S+)\s*$/m)?.[1] || '?';
              broadcastLog(`[Patch] ${nodeName}: host = ${oldVal} → host = 0.0.0.0\n`);
            }
          }
        }
      } catch (err: any) {
        broadcastLog(`[Patch] Error patching nodes dir: ${err.message}\n`);
      }
      if (hostPatched > 0) {
        broadcastLog(`[Patch] config-node.properties host patched (${hostPatched} files) ✓\n`);
      }
    }
  } catch (e: any) {
    broadcastLog(`[Patch] Warning: could not patch docker-compose.yml: ${e.message}\n`);
  }
}

// ---------------------------------------------------------------------------
// Remove hostname: api-node-0 from the rest-gateway service in docker-compose.yml.
//
// When symbol-bootstrap generates docker-compose.yml for a join-network node,
// it assigns `hostname: api-node-0` to the rest-gateway service.  Docker then
// writes "<rest-gateway-ip>  api-node-0" into the container's /etc/hosts, which
// takes priority over Docker DNS.  As a result rest-gateway resolves "api-node-0"
// to its OWN IP (172.20.0.25) instead of the real api-node-0 (172.20.0.4), and
// every connection attempt fails with ECONNREFUSED.
//
// Fix: remove the hostname line so Docker DNS correctly resolves api-node-0.
// ---------------------------------------------------------------------------
function patchRestGatewayHostname(targetDir: string): void {
  const composePath = path.join(targetDir, 'docker', 'docker-compose.yml');
  if (!fs.existsSync(composePath)) return;

  try {
    const content = fs.readFileSync(composePath, 'utf-8');

    // ── Parse YAML to inspect rest-gateway service ──
    let doc: any;
    try {
      doc = yaml.load(content);
    } catch (parseErr: any) {
      broadcastLog(`[Patch] Cannot parse docker-compose.yml: ${parseErr.message}\n`);
      return;
    }

    const restGw = doc?.services?.['rest-gateway'];
    const restGwHostname = String(restGw?.hostname ?? '');
    broadcastLog(`[Patch] rest-gateway hostname in YAML: "${restGwHostname || 'not set'}"\n`);

    // Check for the problematic hostname AND aliases.
    // symbol-bootstrap sets both `hostname: api-node-0` and
    // `networks.default.aliases: [api-node-0]` on the rest-gateway
    // service.  Both cause /etc/hosts inside rest-gateway to map
    // "api-node-0" to its own IP, so it tries to connect to itself
    // on port 7900 instead of the real catapult container.
    const restGwAliases: string[] = restGw?.networks?.default?.aliases ?? [];
    const hasHostname = (restGwHostname === 'api-node-0');
    const hasAlias = restGwAliases.includes('api-node-0');

    if (!hasHostname && !hasAlias) {
      broadcastLog('[Patch] rest-gateway: no hostname/alias=api-node-0 found (skipped)\n');
      return;
    }

    // ── Determine actual service indent level from raw text ──
    const lines = content.split('\n');
    let serviceIndentLen = -1;
    for (const line of lines) {
      const m = line.match(/^(\s+)rest-gateway:\s*$/);
      if (m) {
        serviceIndentLen = m[1].length;
        break;
      }
    }

    if (serviceIndentLen === -1) {
      broadcastLog('[Patch] Warning: could not locate rest-gateway: line in raw text\n');
      return;
    }
    broadcastLog(`[Patch] Detected service indent: ${serviceIndentLen} spaces\n`);

    // ── Remove hostname: api-node-0 AND aliases: [api-node-0] ──
    // We do a two-pass line filter:
    //  1. Track which top-level service block we're in
    //  2. Inside rest-gateway, remove:
    //     - `hostname: api-node-0`
    //     - The `- api-node-0` line inside aliases:
    //       (plus the `aliases:` key itself if it becomes empty)
    const serviceLineRe = new RegExp(`^\\s{${serviceIndentLen}}[\\w-]+:\\s*$`);
    let inRestGateway = false;
    let inAliases = false;
    let aliasIndent = 0;
    const patchedLines: string[] = [];
    let patched = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (serviceLineRe.test(line)) {
        inRestGateway = line.trimStart().startsWith('rest-gateway:');
        inAliases = false;
      }

      if (!inRestGateway) {
        patchedLines.push(line);
        continue;
      }

      // Remove `hostname: api-node-0` (quoted or unquoted)
      if (/^\s+hostname:\s*['"]?api-node-0['"]?\s*$/.test(line)) {
        broadcastLog('[Patch] Removing hostname: api-node-0 from rest-gateway\n');
        patched = true;
        continue;
      }

      // Track aliases: block
      const aliasKeyMatch = line.match(/^(\s+)aliases:\s*$/);
      if (aliasKeyMatch) {
        inAliases = true;
        aliasIndent = aliasKeyMatch[1].length;
        // Don't emit this line yet; we'll decide below whether to keep it
        // after scanning all alias items.  For simplicity, always remove
        // the aliases: line and any `- api-node-0` entries.
        // If there are OTHER aliases, they'll be kept, and we'll re-emit
        // aliases: before them.
        const remaining: string[] = [];
        let j = i + 1;
        while (j < lines.length) {
          const nextLine = lines[j];
          // Still inside aliases array?  Check for list item at deeper indent.
          if (nextLine.match(/^\s+- /)) {
            const itemIndent = nextLine.search(/\S/);
            if (itemIndent > aliasIndent) {
              // This is an alias entry
              if (/^\s+- \s*['"]?api-node-0['"]?\s*$/.test(nextLine)) {
                broadcastLog('[Patch] Removing alias: api-node-0 from rest-gateway networks\n');
                patched = true;
                j++;
                continue;
              } else {
                remaining.push(nextLine);
                j++;
                continue;
              }
            }
          }
          break;
        }
        // Re-emit aliases: with remaining entries (if any)
        if (remaining.length > 0) {
          patchedLines.push(line);  // keep `aliases:`
          for (const r of remaining) patchedLines.push(r);
        } else {
          patched = true;  // aliases block fully removed
        }
        i = j - 1;  // advance past the aliases block
        inAliases = false;
        continue;
      }

      patchedLines.push(line);
    }

    if (patched) {
      fs.writeFileSync(composePath, patchedLines.join('\n'), 'utf-8');
      broadcastLog('[Patch] rest-gateway hostname/alias patch applied ✓\n');
    } else {
      broadcastLog('[Patch] Warning: YAML confirmed hostname/alias but line filter found no match\n');
    }
  } catch (e: any) {
    broadcastLog(`[Patch] Warning: could not patch rest-gateway hostname: ${e.message}\n`);
  }
}

// ---------------------------------------------------------------------------
// Add stop_grace_period: 120s to api-node-0 and api-node-0-broker services in
// docker-compose.yml.  symbol-bootstrap generates no stop_grace_period, so
// Docker uses the default 10 s.  A node that is actively syncing thousands of
// blocks cannot flush catapult state in 10 s → Docker sends SIGKILL → lock
// files are not cleaned up.  120 s gives catapult enough time to shut down
// gracefully so the next Start does not fail with stale lock files.
// ---------------------------------------------------------------------------
function patchStopGracePeriod(targetDir: string): void {
  const composePath = path.join(targetDir, 'docker', 'docker-compose.yml');
  if (!fs.existsSync(composePath)) return;

  try {
    const content = fs.readFileSync(composePath, 'utf-8');
    const lines = content.split('\n');
    // "node"/"broker" are the official-preset service names (no -c file)
    const targetServices = new Set(['api-node-0', 'api-node-0-broker', 'node', 'broker']);
    let currentService: string | null = null;
    let serviceIndent = '';
    const patchedLines: string[] = [];
    let patchedCount = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // Detect top-level service block (4-space indent service names)
      const serviceMatch = line.match(/^(\s{4})([\w-]+):\s*$/);
      if (serviceMatch) {
        currentService = serviceMatch[2];
        serviceIndent = serviceMatch[1];
      }

      patchedLines.push(line);

      // After service name line, check next lines for existing stop_grace_period
      if (currentService && targetServices.has(currentService) && serviceMatch) {
        // Look ahead: does this service block already have stop_grace_period?
        let alreadyPatched = false;
        for (let j = i + 1; j < lines.length; j++) {
          const ahead = lines[j];
          // New service block starts → stop looking
          if (/^\s{4}[\w-]+:\s*$/.test(ahead)) break;
          if (/stop_grace_period/.test(ahead)) {
            alreadyPatched = true;
            break;
          }
        }
        if (!alreadyPatched) {
          patchedLines.push(`${serviceIndent}    stop_grace_period: 120s`);
          patchedCount++;
          broadcastLog(`[Patch] Added stop_grace_period: 120s to service: ${currentService}\n`);
        }
      }
    }

    if (patchedCount > 0) {
      fs.writeFileSync(composePath, patchedLines.join('\n'), 'utf-8');
      broadcastLog(`[Patch] stop_grace_period patch applied to ${patchedCount} service(s) ✓\n`);
    } else {
      broadcastLog(`[Patch] stop_grace_period: already present in all target services (skipped)\n`);
    }
  } catch (e: any) {
    broadcastLog(`[Patch] Warning: could not patch stop_grace_period: ${e.message}\n`);
  }
}

// ---------------------------------------------------------------------------
// Docker Host Mode: patch docker-compose.yml so api-node-0 and broker run
// with network_mode: host instead of the default bridge network.
//
// This eliminates Docker DNAT — external peers connect directly to catapult
// and their real IP addresses are preserved.  Required for 3+ node networks
// where bidirectional peer connections need correct source IPs.
//
// Changes when enabled:
//   1. api-node-0 & broker: add network_mode: "host", remove ports/networks
//   2. db: expose 27017 on 127.0.0.1 so host-network containers can reach it
//   3. config-database.properties: databaseUri → mongodb://127.0.0.1
//   4. rest.json: apiNode.host → bridge gateway IP (rest-gw on bridge reaches catapult on host)
//   5. localNetworks: skip Docker subnet prefix (no DNAT means no need)
// ---------------------------------------------------------------------------
function isDockerHostMode(): boolean {
  try {
    if (fs.existsSync(UI_META_PATH)) {
      const meta = JSON.parse(fs.readFileSync(UI_META_PATH, 'utf-8'));
      return !!meta.dockerHostMode;
    }
  } catch { /* ignore */ }
  return false;
}

function patchDockerHostMode(targetDir: string): void {
  const composePath = path.join(targetDir, 'docker', 'docker-compose.yml');
  if (!fs.existsSync(composePath)) return;

  const hostMode = isDockerHostMode();

  // ─── Rollback: if Host Mode is OFF but compose still has network_mode: host ──
  if (!hostMode) {
    try {
      const doc = yaml.load(fs.readFileSync(composePath, 'utf-8')) as any;
      if (!doc?.services) return;

      let needsWrite = false;

      for (const svcName of ['api-node-0', 'api-node-0-broker', 'node', 'broker']) {
        const svc = doc.services[svcName];
        if (!svc || svc.network_mode !== 'host') continue;

        // Remove network_mode: host → container reverts to default bridge
        delete svc.network_mode;
        needsWrite = true;
        broadcastLog(`[HostMode] ↩️  ${svcName}: removed network_mode=host (rollback to bridge)\n`);

        // Restore default ports for the catapult node service
        if (svcName === 'api-node-0' || svcName === 'node') {
          if (!svc.ports || !svc.ports.some((p: string) => String(p).includes('7900'))) {
            if (!svc.ports) svc.ports = [];
            svc.ports.push('7900:7900');
            broadcastLog(`[HostMode] ↩️  ${svcName}: restored port 7900:7900\n`);
          }
        }
      }

      // Restore db: remove localhost-only 27017 port if it was added by host mode
      const dbSvc = doc.services['db'];
      if (dbSvc?.ports) {
        const idx = dbSvc.ports.findIndex((p: string) =>
          String(p) === '127.0.0.1:27017:27017'
        );
        if (idx >= 0) {
          dbSvc.ports.splice(idx, 1);
          if (dbSvc.ports.length === 0) delete dbSvc.ports;
          needsWrite = true;
          broadcastLog('[HostMode] ↩️  db: removed 127.0.0.1:27017:27017 (rollback)\n');
        }
      }

      if (needsWrite) {
        fs.writeFileSync(composePath, yaml.dump(doc, { lineWidth: 120, noRefs: true }), 'utf-8');
        broadcastLog('[HostMode] ✅ docker-compose.yml rolled back to bridge mode\n');

        // Also rollback config-database.properties: mongodb://127.0.0.1 → mongodb://db
        const nodesDir = path.join(targetDir, 'nodes');
        if (fs.existsSync(nodesDir)) {
          for (const nodeName of fs.readdirSync(nodesDir)) {
            for (const configDir of ['server-config', 'broker-config']) {
              const dbCfgPath = path.join(nodesDir, nodeName, configDir, 'resources', 'config-database.properties');
              if (!fs.existsSync(dbCfgPath)) continue;
              let content = fs.readFileSync(dbCfgPath, 'utf-8');
              if (/databaseUri\s*=.*127\.0\.0\.1/.test(content)) {
                content = content.replace(
                  /^(databaseUri\s*=\s*).+$/m,
                  '$1mongodb://db:27017'
                );
                fs.writeFileSync(dbCfgPath, content, 'utf-8');
                broadcastLog(`[HostMode] ↩️  ${nodeName}/${configDir}: databaseUri → mongodb://db:27017\n`);
              }
            }
          }
        }
        // rest.json apiNode.host is handled by patchRestJsonApiNodeHost() which
        // already runs in the start flow and resets it to "api-node-0".
      }
    } catch (e: any) {
      broadcastLog(`[HostMode] ⚠️  Rollback failed: ${e.message}\n`);
    }
    return; // Host mode is OFF — nothing more to do
  }

  // ─── Forward: Host Mode is ON — apply patches ────────────────────────────

  broadcastLog('[HostMode] 🖧 Docker Host Mode enabled — patching docker-compose.yml...\n');

  try {
    const doc = yaml.load(fs.readFileSync(composePath, 'utf-8')) as any;
    if (!doc?.services) return;

    // --- 1. Patch the catapult node + broker services → network_mode: "host" ---
    // Service names vary by symbol-bootstrap version/assembly/preset:
    //   - "api-node-0" (custom networks) / "node" (official presets)
    //   - "api-node-0-broker" (some assemblies) / "broker" (dual assembly)
    // Patch whichever exists.
    for (const svcName of ['api-node-0', 'api-node-0-broker', 'node', 'broker']) {
      const svc = doc.services[svcName];
      if (!svc) continue;

      svc.network_mode = 'host';
      delete svc.ports;
      delete svc.networks;

      // depends_on must remain so Docker starts db first
      broadcastLog(`[HostMode]   ${svcName}: network_mode=host, removed ports/networks\n`);
    }

    // --- 2. Patch db: expose 27017 on localhost only ---
    const dbSvc = doc.services['db'];
    if (dbSvc) {
      // Ensure ports array exists and includes localhost binding
      if (!dbSvc.ports) dbSvc.ports = [];
      const hasMongoPort = dbSvc.ports.some((p: string) =>
        String(p).includes('27017')
      );
      if (!hasMongoPort) {
        dbSvc.ports.push('127.0.0.1:27017:27017');
        broadcastLog('[HostMode]   db: added port 127.0.0.1:27017:27017\n');
      }
    }

    // --- 3. Patch rest-gateway: keep on bridge but connect to host via host.docker.internal ---
    // rest-gateway needs to stay on bridge (it needs the Docker DNS for db).
    // It connects to catapult via apiNode.host — patched separately in rest.json.

    // Write patched compose
    fs.writeFileSync(composePath, yaml.dump(doc, { lineWidth: 120, noRefs: true }), 'utf-8');
    broadcastLog('[HostMode] ✅ docker-compose.yml patched for host network mode\n');

    // --- 4. Patch config-database.properties: databaseUri → mongodb://127.0.0.1 ---
    const nodesDir = path.join(targetDir, 'nodes');
    if (fs.existsSync(nodesDir)) {
      for (const nodeName of fs.readdirSync(nodesDir)) {
        for (const configDir of ['server-config', 'broker-config']) {
          const dbCfgPath = path.join(nodesDir, nodeName, configDir, 'resources', 'config-database.properties');
          if (!fs.existsSync(dbCfgPath)) continue;
          let content = fs.readFileSync(dbCfgPath, 'utf-8');
          const oldMatch = content.match(/^(databaseUri\s*=\s*)(.+)$/m);
          if (oldMatch && !oldMatch[2].includes('127.0.0.1')) {
            content = content.replace(
              /^(databaseUri\s*=\s*).+$/m,
              '$1mongodb://127.0.0.1:27017'
            );
            fs.writeFileSync(dbCfgPath, content, 'utf-8');
            broadcastLog(`[HostMode]   ${nodeName}/${configDir}: databaseUri → mongodb://127.0.0.1:27017\n`);
          }
        }
      }
    }

    // --- 5. Patch rest.json: apiNode.host → bridge gateway IP ---
    //
    // rest-gateway stays on the bridge network (docker_default) while api-node-0
    // runs with network_mode: host (Linux VM's network namespace).
    //
    // On Docker Desktop for Windows, host.docker.internal → 192.168.65.254
    // (the Windows host), NOT the Linux VM where catapult actually listens.
    // Bridge containers can reach host-network containers via the bridge
    // gateway IP (e.g. 172.20.0.1) — this is the Linux VM's interface on
    // the docker_default bridge.
    //
    // We dynamically discover this gateway IP via `docker network inspect`.
    // Fallback order: gateway IP → 172.20.0.1 → host.docker.internal
    let bridgeGatewayIp = 'host.docker.internal'; // fallback
    try {
      // Find the compose-project network (typically named "docker_default")
      const composeNetworkName = 'docker_default';
      const inspectJson = execSync(
        `docker network inspect ${composeNetworkName} --format "{{range .IPAM.Config}}{{.Gateway}}{{end}}" 2>/dev/null || true`,
        { encoding: 'utf-8', timeout: 10_000 },
      ).trim();
      if (inspectJson && /^\d+\.\d+\.\d+\.\d+$/.test(inspectJson)) {
        bridgeGatewayIp = inspectJson;
        broadcastLog(`[HostMode]   Bridge gateway IP discovered: ${bridgeGatewayIp}\n`);
      } else {
        // Gateway not explicitly set — derive from subnet (x.x.x.0/24 → x.x.x.1)
        const subnetJson = execSync(
          `docker network inspect ${composeNetworkName} --format "{{range .IPAM.Config}}{{.Subnet}}{{end}}" 2>/dev/null || true`,
          { encoding: 'utf-8', timeout: 10_000 },
        ).trim();
        const subnetMatch = subnetJson.match(/^(\d+\.\d+\.\d+)\.\d+\//);
        if (subnetMatch) {
          bridgeGatewayIp = `${subnetMatch[1]}.1`;
          broadcastLog(`[HostMode]   Bridge gateway IP derived from subnet ${subnetJson}: ${bridgeGatewayIp}\n`);
        } else {
          broadcastLog(`[HostMode]   ⚠️ Could not determine bridge gateway IP, falling back to host.docker.internal\n`);
        }
      }
    } catch (e: any) {
      broadcastLog(`[HostMode]   ⚠️ Bridge gateway discovery failed: ${e.message}, falling back to host.docker.internal\n`);
    }

    const gwDir = path.join(targetDir, 'gateways');
    if (fs.existsSync(gwDir)) {
      for (const gwName of fs.readdirSync(gwDir)) {
        const candidates = [
          path.join(gwDir, gwName, 'rest.json'),
          path.join(gwDir, gwName, 'userconfig', 'resources', 'rest.json'),
        ];
        for (const restJsonPath of candidates) {
          if (!fs.existsSync(restJsonPath)) continue;
          try {
            const obj = JSON.parse(fs.readFileSync(restJsonPath, 'utf-8'));
            let changed = false;

            // apiNode.host → bridge gateway IP so rest-gw (bridge) can reach catapult (host)
            if (obj?.apiNode?.host && obj.apiNode.host !== bridgeGatewayIp) {
              const oldHost = obj.apiNode.host;
              obj.apiNode.host = bridgeGatewayIp;
              changed = true;
              broadcastLog(`[HostMode]   rest.json (${gwName}): apiNode.host ${oldHost} → ${bridgeGatewayIp}\n`);
            }

            // db.url → mongodb://db:27017 (rest-gw is on bridge, db is also on bridge)
            // No change needed for db — rest-gateway and db are both on the bridge network.

            if (changed) {
              fs.writeFileSync(restJsonPath, JSON.stringify(obj, null, 2), 'utf-8');
            }
          } catch (e: any) {
            broadcastLog(`[HostMode]   Warning: could not patch ${restJsonPath}: ${e.message}\n`);
          }
        }
      }
    }

    broadcastLog('[HostMode] ✅ All host mode patches applied\n');
  } catch (e: any) {
    broadcastLog(`[HostMode] ⚠️  Patch failed: ${e.message}\n`);
  }
}

// ---------------------------------------------------------------------------
// Make rest.json valid for both REST 2.4.x and 2.5.x.
//
// The bundled symbol-bootstrap (v1.1.10) writes a REST 2.4 rest.json. REST
// 2.5.x (Fastify) exits at startup without `routeExtensions` ("plugin
// 'undefined' not supported by route system") and silently disables
// throttling unless `throttling.max` / `throttling.timeWindow` are set. 2.4.x
// ignores the new keys and still reads `burst` / `rate`, so writing the union
// lets a node switch REST images in either direction without regenerating.
// Values follow symbol-bootstrap v1.1.14 (60 requests per 1000 ms).
// ---------------------------------------------------------------------------
function patchRestJsonCompat(targetDir: string): void {
  const gatewaysDir = path.join(targetDir, 'gateways');
  if (!fs.existsSync(gatewaysDir)) return;
  for (const gwName of fs.readdirSync(gatewaysDir)) {
    for (const file of [path.join(gatewaysDir, gwName, 'rest.json'),
      path.join(gatewaysDir, gwName, 'userconfig', 'resources', 'rest.json')]) {
      if (!fs.existsSync(file)) continue;
      try {
        const config = JSON.parse(fs.readFileSync(file, 'utf-8'));
        const before = JSON.stringify(config);
        if (!Array.isArray(config.routeExtensions)) config.routeExtensions = [];
        const throttling = config.throttling && typeof config.throttling === 'object' ? config.throttling : {};
        config.throttling = { burst: 80, rate: 60, max: 60, timeWindow: 1000, ...throttling };
        if (typeof config.trustProxy !== 'boolean') config.trustProxy = false;
        if (JSON.stringify(config) !== before) {
          fs.writeFileSync(file, JSON.stringify(config, null, 2), 'utf-8');
          broadcastLog(`[Patch] rest.json (${gwName}): added REST 2.5 keys (routeExtensions, throttling.max/timeWindow, trustProxy)\n`);
        }
      } catch (e: any) {
        broadcastLog(`[Patch] Warning: rest.json (${gwName}) compatibility patch failed: ${e.message}\n`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Fix rest.json apiNode.host when symbol-bootstrap hardcodes a Docker IP.
//
// symbol-bootstrap writes the api-node-0 container IP (e.g. 172.20.0.25) into
// gateways/rest-gateway/rest.json at `apiNode.host` during `config`.  After a
// Full Reset Docker IPAM may assign that same IP to rest-gateway itself, so
// rest-gateway ends up connecting to its own port 7900 → ECONNREFUSED.
//
// Fix: replace any non-hostname value (IP address or wrong hostname) with the
// stable container name "api-node-0" so Docker DNS always resolves correctly.
// ---------------------------------------------------------------------------
function patchRestJsonApiNodeHost(targetDir: string): void {
  // In Docker Host Mode, rest.json host is patched to bridge gateway IP.
  // Do not overwrite that value here.
  if (isDockerHostMode()) {
    broadcastLog('[Patch] rest.json apiNode.host: skipped in Docker Host Mode\n');
    return;
  }

  const resolveApiNodeHost = (): string => {
    try {
      const composePath = path.join(targetDir, 'docker', 'docker-compose.yml');
      if (fs.existsSync(composePath)) {
        const doc = yaml.load(fs.readFileSync(composePath, 'utf-8')) as any;
        const services = doc?.services ?? {};
        if (services['api-node-0']) return 'api-node-0';
        if (services['node']) return 'node';
      }
    } catch {
      // Ignore and use fallback
    }
    return 'api-node-0';
  };

  const desiredApiNodeHost = resolveApiNodeHost();
  broadcastLog(`[Patch] rest.json desired apiNode.host = "${desiredApiNodeHost}"\n`);

  const gatewaysDir = path.join(targetDir, 'gateways');
  if (!fs.existsSync(gatewaysDir)) {
    broadcastLog('[Patch] gateways/ not found, skipping rest.json apiNode.host patch\n');
    return;
  }

  // Walk every sub-directory under gateways/ and patch all rest.json files.
  // (symbol-bootstrap may generate multiple gateway dirs in future.)
  let patchedCount = 0;
  try {
    for (const gwName of fs.readdirSync(gatewaysDir)) {
      // Check both known locations: direct and userconfig/resources
      const candidates = [
        path.join(gatewaysDir, gwName, 'rest.json'),
        path.join(gatewaysDir, gwName, 'userconfig', 'resources', 'rest.json'),
      ];
      for (const restJsonPath of candidates) {
        if (!fs.existsSync(restJsonPath)) continue;
        try {
          const raw = fs.readFileSync(restJsonPath, 'utf-8');
          const obj = JSON.parse(raw);
          const current: string = obj?.apiNode?.host ?? '';
          broadcastLog(`[Patch] rest.json (${gwName}) apiNode.host = "${current}"\n`);

          // Only patch if the host looks like an IP address (not already a hostname)
          const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(current.trim());
          const isWrongHost = current.trim() !== '' && current.trim() !== desiredApiNodeHost;

          if (isIp) {
            obj.apiNode.host = desiredApiNodeHost;
            fs.writeFileSync(restJsonPath, JSON.stringify(obj, null, 2), 'utf-8');
            broadcastLog(`[Patch] rest.json (${gwName}): apiNode.host ${current} → ${desiredApiNodeHost} ✓\n`);
            patchedCount++;
          } else if (isWrongHost) {
            // Unexpected hostname — patch defensively
            obj.apiNode.host = desiredApiNodeHost;
            fs.writeFileSync(restJsonPath, JSON.stringify(obj, null, 2), 'utf-8');
            broadcastLog(`[Patch] rest.json (${gwName}): apiNode.host "${current}" → ${desiredApiNodeHost} (unexpected value, patched) ✓\n`);
            patchedCount++;
          } else {
            broadcastLog(`[Patch] rest.json (${gwName}): apiNode.host already correct (skipped)\n`);
          }
        } catch (e: any) {
          broadcastLog(`[Patch] Warning: could not patch ${restJsonPath}: ${e.message}\n`);
        }
      }
    }
    if (patchedCount === 0) {
      broadcastLog('[Patch] rest.json apiNode.host: all gateways already correct\n');
    } else {
      broadcastLog(`[Patch] rest.json apiNode.host: patched ${patchedCount} file(s) ✓\n`);
    }
  } catch (e: any) {
    broadcastLog(`[Patch] Warning: rest.json patch failed: ${e.message}\n`);
  }
}

// ---------------------------------------------------------------------------
// Promote networkProperties.chain.* / plugin.* values to the document root
// of custom-preset.yml.
//
// symbol-bootstrap generates config-network.properties via mustache templates
// that read FLAT (top-level) keys from the merged preset.  A deep-merge of
//   customPreset.networkProperties.chain.blockGenerationTargetTime: 30s
// on top of
//   basePreset.blockGenerationTargetTime: 15s
// does NOT update the base preset's top-level value; only the nested path is
// set.  We must duplicate every chain/plugin key at the document root so
// bootstrap's mustache templates can pick them up.
//
// This must be called BEFORE `symbol-bootstrap config`.
//
// Exceptions:
//   currencyMosaicId, harvestingMosaicId — managed by backfillMosaicIds()
//   after nemesis generation.  We do not promote them here to avoid
//   bootstrapping with a stale ID from a previous run.
// ---------------------------------------------------------------------------
function normalizePresetTopLevelOverrides(presetPath: string): void {
  if (!fs.existsSync(presetPath)) return;
  try {
    const content = fs.readFileSync(presetPath, 'utf-8');
    const doc = yaml.load(content) as Record<string, unknown>;
    if (!doc || typeof doc !== 'object') return;

    const SKIP_KEYS = new Set(['currencyMosaicId', 'harvestingMosaicId']);
    let promoted = 0;

    const np = doc.networkProperties as Record<string, unknown> | undefined;
    if (np) {
      const promoteSection = (section: Record<string, unknown> | undefined) => {
        if (!section) return;
        for (const [k, v] of Object.entries(section)) {
          if (SKIP_KEYS.has(k)) continue;
          if (v === undefined || v === null || v === '') continue;
          // Convert quoted-number strings like "8'998'999'998'000'000" to Number
          // so bootstrap arithmetic (Math.min/floor etc.) works correctly.
          let topVal: unknown = v;
          if (typeof v === 'string' && /^\d[\d']*$/.test(v)) {
            const num = Number(v.replace(/'/g, ''));
            if (!isNaN(num)) topVal = num;
          }
          doc[k] = topVal;
          promoted++;
        }
      };
      promoteSection(np.chain as Record<string, unknown> | undefined);
      promoteSection(np.plugin as Record<string, unknown> | undefined);
    }

    if (promoted > 0) {
      fs.writeFileSync(presetPath, yaml.dump(doc, { lineWidth: 120, noRefs: true }), 'utf-8');
      broadcastLog(`[Preset] ✅ Promoted ${promoted} networkProperties.chain/plugin keys to top level\n`);
    } else {
      broadcastLog('[Preset] No chain/plugin keys needed promotion\n');
    }

    // ── Also promote networkType / networkIdentifier from ui-meta ──────────
    // symbol-bootstrap bootstrap preset defaults to networkType: 152 (testnet).
    // If the user chose a different type (e.g. private/privateTest) it must be
    // written to the preset top-level so bootstrap config uses the right value.
    try {
      if (fs.existsSync(UI_META_PATH)) {
        const meta = parseJsonFile(UI_META_PATH);
        // Map networkType string → symbol-bootstrap network name
        // symbol-bootstrap recognises: testnet, mainnet, private, privateTest
        const NI_TO_BOOTSTRAP: Record<number, string> = {
          104: 'mainnet', 152: 'testnet', 120: 'private', 168: 'privateTest',
        };
        const ID_TO_BOOTSTRAP: Record<string, string> = {
          mainnet: 'mainnet', testnet: 'testnet',
          private: 'private', privateTest: 'privateTest',
        };
        let bootstrapNetworkName: string | null = null;
        if (meta.networkType && ID_TO_BOOTSTRAP[meta.networkType as string]) {
          bootstrapNetworkName = ID_TO_BOOTSTRAP[meta.networkType as string];
        } else if (meta.networkIdentifier !== undefined) {
          bootstrapNetworkName = NI_TO_BOOTSTRAP[Number(meta.networkIdentifier)] ?? null;
        }
        if (bootstrapNetworkName) {
          // Read + re-write with networkIdentifier promoted
          const docCur = yaml.load(fs.readFileSync(presetPath, 'utf-8')) as Record<string, unknown>;
          docCur.networkIdentifier = bootstrapNetworkName;
          fs.writeFileSync(presetPath, yaml.dump(docCur, { lineWidth: 120, noRefs: true }), 'utf-8');
          broadcastLog(`[Preset] ✅ Promoted networkIdentifier = ${bootstrapNetworkName} to top level\n`);
        }
      }
    } catch (e: any) {
      broadcastLog(`[Preset] ⚠️  Could not promote networkIdentifier: ${e.message}\n`);
    }
  } catch (e: any) {
    broadcastLog(`[Preset] ⚠️  normalizePresetTopLevelOverrides failed: ${e.message}\n`);
  }
}

// ---------------------------------------------------------------------------
// Read the actual currency mosaic ID from the generated nemesis seed block.
//
// Background: symbol-bootstrap config generates config-network.properties
// with currencyMosaicId = ID of the base-preset's standalone "currency"
// mosaic (nonce=0, computed from nemesisSigner address).
// But when a custom baseNamespace is set (e.g. "bootarou"), nemgen creates
// "bootarou:point" as a NAMESPACE-SCOPED mosaic whose ID is computed via
// SHA3-256 from the namespace path — a completely different value.
// The catapult server checks that the sum of harvestingMosaicId outflows
// in the nemesis block receipts equals totalChainImportance.  If
// harvestingMosaicId points at the wrong mosaic, outflows = 0 → crash.
//
// This function reads nemesis/seed/00000/00001.dat and extracts the mosaic
// ID from any EmbeddedMosaicDefinitionTransaction (type 0x414D) whose body
// is consistent with non-zero supply.  If found, that ID is the true
// currencyMosaicId that matches what is actually in the nemesis block.
// ---------------------------------------------------------------------------
function readMosaicIdFromNemesisSeed(targetDir: string): string {
  const datPath = path.join(targetDir, 'nemesis', 'seed', '00000', '00001.dat');
  if (!fs.existsSync(datPath)) return '';

  try {
    const data = fs.readFileSync(datPath);
    const MOSAIC_DEF_TYPE = 0x414D;
    // Transaction header layout (catapult):
    //   size(4) reserved(4) signature(64) signerPublicKey(32) reserved2(4)
    //   version(1) network(1) type(2)   → total header = 112 bytes
    // EmbeddedMosaicDefinitionTransaction body (after header):
    //   nonce(4) mosaicId(8) flags(1) divisibility(1) duration(8)
    const HEADER_SIZE = 112;
    // Regular (non-embedded) transaction body layout:
    //   fee (8) + deadline (8) + [tx-specific body]
    // MosaicDefinitionTransaction-specific body (after fee+deadline):
    //   id (8) ← this is what we want
    //   duration (8)
    //   nonce (4)
    //   flags (1)
    //   divisibility (1)
    const FEE_DEADLINE_SIZE = 16;  // fee(8) + deadline(8) before tx-specific body
    const ids: bigint[] = [];

    for (let offset = 0; offset + HEADER_SIZE + FEE_DEADLINE_SIZE + 8 <= data.length; offset++) {
      const txType = data.readUInt16LE(offset + 110);
      if (txType !== MOSAIC_DEF_TYPE) continue;

      const txSize = data.readUInt32LE(offset);
      if (txSize < HEADER_SIZE || txSize > data.length - offset) continue;

      // mosaicId is at: header + fee(8) + deadline(8)
      const idLo = data.readUInt32LE(offset + HEADER_SIZE + FEE_DEADLINE_SIZE);
      const idHi = data.readUInt32LE(offset + HEADER_SIZE + FEE_DEADLINE_SIZE + 4);
      if (idLo === 0 && idHi === 0) continue;
      const id = (BigInt(idHi) << 32n) | BigInt(idLo);
      ids.push(id);
      // Advance past this transaction to avoid re-scanning its bytes
      offset += txSize - 1;
    }

    if (ids.length === 0) return '';

    // Use the last found mosaic ID — the namespace-scoped mosaic is defined
    // after the standalone bootstrap "currency" mosaic in the block.
    const chosen = ids[ids.length - 1];
    const hex = chosen.toString(16).toUpperCase().padStart(16, '0');
    const formatted = "0x" + hex.match(/.{1,4}/g)!.join("'");
    broadcastLog(`[MosaicID] Detected mosaic IDs in nemesis block: ${ids.map(id => '0x'+id.toString(16).toUpperCase().padStart(16,'0')).join(', ')}\n`);
    broadcastLog(`[MosaicID] Using last (namespace) mosaic ID: ${formatted}\n`);
    return formatted;
  } catch (e: any) {
    broadcastLog(`[MosaicID] ⚠️  Could not read mosaic ID from nemesis seed: ${e.message}\n`);
    return '';
  }
}

// ---------------------------------------------------------------------------
// Read generated MosaicIDs from config-network.properties after
// symbol-bootstrap config and write them back to custom-preset.yml.
// This is needed because bootstrap preset auto-generates the IDs from the
// nemesis signer + nonce, and we need them in custom-preset.yml for export
// and display in the UI.
// ---------------------------------------------------------------------------
// REST/Share IDs can be bare hex; Catapult properties require the 0x prefix.
// Match bootstrap's grouping so existing Fast Sync configuration hashes remain valid.
function mosaicIdProperty(value: string): string {
  const hex = value.trim().replace(/^0x/i, '').replace(/'/g, '');
  if (!/^[0-9a-fA-F]{1,16}$/.test(hex)) throw new Error('Invalid mosaic ID in network configuration');
  return '0x' + hex.toUpperCase().padStart(16, '0').match(/.{4}/g)!.join("'");
}

function backfillMosaicIds(targetDir: string, basePreset?: string): void {
  const isOfficialPreset = basePreset === 'testnet' || basePreset === 'mainnet';
  if (isOfficialPreset) {
    broadcastLog(`[MosaicID] Official preset (${basePreset}) detected — skipping MosaicID/generationHash backfill from custom-preset.yml\n`);
    return;
  }

  const nodesDir = path.join(targetDir, 'nodes');
  if (!fs.existsSync(nodesDir)) {
    broadcastLog('[MosaicID] No nodes directory found — skipping MosaicID backfill\n');
    return;
  }

  // ── Join-network mode detection ─────────────────────────────────────────
  // When the user applied a JoinNetwork config, the correct currencyMosaicId
  // and harvestingMosaicId (from the source node) are already in
  // custom-preset.yml under networkProperties.chain.  symbol-bootstrap config
  // recomputes mosaic IDs locally from the join PC's own nemesisSigner key,
  // which produces DIFFERENT IDs.  If we let backfillMosaicIds read from
  // config-network.properties (bootstrap's local computation) and write back,
  // the correct IDs are overwritten with wrong ones.
  //
  // Fix: in join-node mode, treat the IDs in custom-preset.yml as authoritative
  // and use them to PATCH config-network.properties instead of the other way around.
  let isJoinNode = false;
  try {
    if (fs.existsSync(UI_META_PATH)) {
      const meta = parseJsonFile(UI_META_PATH);
      isJoinNode = !!(meta.sourceNodeUrl);
    }
  } catch { /* ignore */ }

  let currencyId = '';
  let harvestId = '';

  // Determine whether user configured single-currency mode (only 1 mosaic)
  let userMosaicCount = 2; // default: dual
  let presetDoc: Record<string, unknown> | null = null;
  try {
    presetDoc = yaml.load(fs.readFileSync(PRESET_PATH, 'utf-8')) as Record<string, unknown>;
    const nemesis = presetDoc?.nemesis as Record<string, unknown> | undefined;
    if (nemesis?.mosaics && Array.isArray(nemesis.mosaics)) {
      userMosaicCount = nemesis.mosaics.length;
    }
  } catch { /* ignore */ }

  if (isJoinNode) {
    // ── Join mode: read authoritative IDs from custom-preset.yml ───────────
    // These were fetched from the source node during JoinNetwork config apply.
    // Patch config-network.properties to match — without touching custom-preset.yml.
    const npJoin = (presetDoc?.networkProperties as Record<string, unknown> | undefined) ?? {};
    const chainJoin = (npJoin.chain as Record<string, unknown> | undefined) ?? {};
    const joinCurrency = String(chainJoin.currencyMosaicId ?? '').trim();
    const joinHarvest  = String(chainJoin.harvestingMosaicId ?? '').trim();
    if (joinCurrency || joinHarvest) {
      broadcastLog(`[MosaicID] Join-node mode: using IDs from custom-preset.yml\n`);
      broadcastLog(`[MosaicID]   currencyMosaicId  = ${joinCurrency || '(not set)'}\n`);
      broadcastLog(`[MosaicID]   harvestingMosaicId = ${joinHarvest || '(not set)'}\n`);
      const patchMosaicFile = (cfgPath: string): void => {
        if (!fs.existsSync(cfgPath)) return;
        let c = fs.readFileSync(cfgPath, 'utf-8');
        if (joinCurrency) c = c.replace(/^(currencyMosaicId\s*=\s*)\S+/m,  `$1${mosaicIdProperty(joinCurrency)}`);
        if (joinHarvest)  c = c.replace(/^(harvestingMosaicId\s*=\s*)\S+/m, `$1${mosaicIdProperty(joinHarvest)}`);
        fs.writeFileSync(cfgPath, c, 'utf-8');
        broadcastLog(`[MosaicID] Patched mosaic IDs in ${path.relative(targetDir, cfgPath)}\n`);
      };
      for (const nodeName of fs.readdirSync(nodesDir)) {
        for (const configDir of ['server-config', 'broker-config']) {
          patchMosaicFile(path.join(nodesDir, nodeName, configDir, 'resources', 'config-network.properties'));
        }
      }
      const gwDirJoin = path.join(targetDir, 'gateways');
      if (fs.existsSync(gwDirJoin)) {
        for (const gw of fs.readdirSync(gwDirJoin)) {
          patchMosaicFile(path.join(gwDirJoin, gw, 'api-node-config', 'config-network.properties'));
        }
      }
      broadcastLog('[MosaicID] ✅ config-network.properties patched with join-network mosaic IDs\n');
    } else {
      broadcastLog('[MosaicID] Join-node mode but no mosaic IDs in custom-preset.yml — falling through to bootstrap backfill\n');
      isJoinNode = false;  // fall through to normal backfill logic below
    }

    if (isJoinNode) return;  // skip bootstrap backfill entirely in join mode
  }

  for (const nodeName of fs.readdirSync(nodesDir)) {
    const configPath = path.join(nodesDir, nodeName, 'server-config', 'resources', 'config-network.properties');
    if (!fs.existsSync(configPath)) continue;

    const content = fs.readFileSync(configPath, 'utf-8');
    const cm = content.match(/currencyMosaicId\s*=\s*(\S+)/);
    const hm = content.match(/harvestingMosaicId\s*=\s*(\S+)/);
    if (cm) currencyId = cm[1];
    if (hm) harvestId = hm[1];
    break; // Only need one node
  }

  if (!currencyId && !harvestId) {
    broadcastLog('[MosaicID] No MosaicIDs found in generated config\n');
    return;
  }

  // Single-currency mode: when user defined only 1 mosaic, harvestingMosaicId
  // should equal currencyMosaicId.  symbol-bootstrap's _.merge() merges arrays
  // by index, so the base preset's 2nd harvest mosaic survives and generates a
  // separate ID (nonce=1).  We override it here after config.
  if (userMosaicCount <= 1 && currencyId) {
    // When a custom baseNamespace is configured (e.g. "bootarou"), nemgen
    // generates "bootarou:point" as a namespace-scoped mosaic.  Its ID is
    // derived from the namespace path via SHA3-256 — completely different from
    // the bootstrap-computed standalone "currency" mosaic ID that ends up in
    // config-network.properties.  Read the TRUE mosaic ID directly from the
    // generated nemesis block to avoid the mismatch.
    const nemesisMosaicId = readMosaicIdFromNemesisSeed(targetDir);
    if (nemesisMosaicId) {
      broadcastLog(`[MosaicID] Single-currency: overriding currencyMosaicId/harvestingMosaicId with nemesis-derived ID: ${nemesisMosaicId}\n`);
      currencyId = nemesisMosaicId;
    } else {
      broadcastLog(`[MosaicID] Single-currency: could not read nemesis mosaic ID — using config-derived currencyMosaicId\n`);
    }
    broadcastLog(`[MosaicID] Single-currency mode: forcing harvestingMosaicId = currencyMosaicId = ${currencyId}\n`);
    harvestId = currencyId;

    // Read currency supply for totalChainImportance patch
    let currencySupply = '';
    try {
      const nemesis = presetDoc?.nemesis as Record<string, unknown> | undefined;
      const mosaics = nemesis?.mosaics as any[] | undefined;
      if (mosaics?.[0]?.supply != null) {
        currencySupply = String(mosaics[0].supply).replace(/'/g, '');
      }
    } catch { /* ignore */ }
    // Format with apostrophes for catapult config compatibility
    const formattedSupply = currencySupply
      ? currencySupply.replace(/\B(?=(\d{3})+(?!\d))/g, "'")
      : '';

    // Patch config-network.properties in all nodes & brokers
    for (const nodeName of fs.readdirSync(nodesDir)) {
      for (const configDir of ['server-config', 'broker-config']) {
        const configPath = path.join(nodesDir, nodeName, configDir, 'resources', 'config-network.properties');
        if (!fs.existsSync(configPath)) continue;
        let content = fs.readFileSync(configPath, 'utf-8');
        content = content.replace(
          /currencyMosaicId\s*=\s*\S+/,
          `currencyMosaicId = ${currencyId}`,
        );
        content = content.replace(
          /harvestingMosaicId\s*=\s*\S+/,
          `harvestingMosaicId = ${currencyId}`,
        );
        if (formattedSupply) {
          content = content.replace(
            /totalChainImportance\s*=\s*\S+/,
            `totalChainImportance = ${formattedSupply}`,
          );
          // maxHarvesterBalance must be >= largest account balance.
          // In single-currency mode accounts can hold a large share of the
          // total supply, easily exceeding the default 50'000'000'000'000.
          content = content.replace(
            /maxHarvesterBalance\s*=\s*\S+/,
            `maxHarvesterBalance = ${formattedSupply}`,
          );
        }
        fs.writeFileSync(configPath, content, 'utf-8');
        broadcastLog(`[MosaicID] Patched harvestingMosaicId${formattedSupply ? ' + totalChainImportance + maxHarvesterBalance' : ''} in ${nodeName}/${configDir}\n`);
      }
    }

    // Also patch gateway api-node-config copies
    const gwDir = path.join(targetDir, 'gateways');
    if (fs.existsSync(gwDir)) {
      for (const gwName of fs.readdirSync(gwDir)) {
        const gwConfigPath = path.join(gwDir, gwName, 'api-node-config', 'config-network.properties');
        if (!fs.existsSync(gwConfigPath)) continue;
        let gwContent = fs.readFileSync(gwConfigPath, 'utf-8');
        gwContent = gwContent.replace(
          /currencyMosaicId\s*=\s*\S+/,
          `currencyMosaicId = ${currencyId}`,
        );
        gwContent = gwContent.replace(
          /harvestingMosaicId\s*=\s*\S+/,
          `harvestingMosaicId = ${currencyId}`,
        );
        if (formattedSupply) {
          gwContent = gwContent.replace(
            /totalChainImportance\s*=\s*\S+/,
            `totalChainImportance = ${formattedSupply}`,
          );
          gwContent = gwContent.replace(
            /maxHarvesterBalance\s*=\s*\S+/,
            `maxHarvesterBalance = ${formattedSupply}`,
          );
        }
        fs.writeFileSync(gwConfigPath, gwContent, 'utf-8');
        broadcastLog(`[MosaicID] Patched gateway ${gwName}/api-node-config\n`);
      }
    }
  }

  broadcastLog(`[MosaicID] Generated: currencyMosaicId=${currencyId}, harvestingMosaicId=${harvestId}\n`);

  // Write to custom-preset.yml
  try {
    const doc = yaml.load(fs.readFileSync(PRESET_PATH, 'utf-8')) as Record<string, unknown>;
    if (!doc.networkProperties) doc.networkProperties = {};
    const np = doc.networkProperties as Record<string, unknown>;
    if (!np.chain) np.chain = {};
    const chain = np.chain as Record<string, unknown>;

    if (currencyId) chain.currencyMosaicId = currencyId;
    if (harvestId) chain.harvestingMosaicId = harvestId;

    // Single-currency: also write totalChainImportance = currency supply
    if (userMosaicCount <= 1 && currencyId) {
      const nemesis = doc?.nemesis as Record<string, unknown> | undefined;
      const mosaics = nemesis?.mosaics as any[] | undefined;
      if (mosaics?.[0]?.supply != null) {
        const supply = String(mosaics[0].supply).replace(/'/g, '');
        chain.totalChainImportance = supply;
        doc.totalChainImportance = Number(supply);
      }
    }

    // Also set top-level for mustache templates
    if (currencyId) doc.currencyMosaicId = currencyId;
    if (harvestId) doc.harvestingMosaicId = harvestId;

    // Backfill nemesisGenerationHashSeed from generated preset.yml
    // This ensures custom-preset.yml always contains the generation hash for export
    const generatedPresetPath = path.join(targetDir, 'preset.yml');
    if (fs.existsSync(generatedPresetPath)) {
      try {
        const genDoc = yaml.load(fs.readFileSync(generatedPresetPath, 'utf-8')) as Record<string, unknown>;
        if (genDoc.nemesisGenerationHashSeed && !np.nemesisGenerationHashSeed) {
          np.nemesisGenerationHashSeed = genDoc.nemesisGenerationHashSeed;
          broadcastLog(`[MosaicID] Backfilled nemesisGenerationHashSeed: ${genDoc.nemesisGenerationHashSeed}\n`);
        }
        if (genDoc.nemesisSignerPublicKey && !np.nemesisSignerPublicKey) {
          np.nemesisSignerPublicKey = genDoc.nemesisSignerPublicKey;
          broadcastLog(`[MosaicID] Backfilled nemesisSignerPublicKey\n`);
        }
      } catch (e: any) {
        broadcastLog(`[MosaicID] ⚠️  Could not read generated preset for backfill: ${e.message}\n`);
      }
    }

    // ── Patch generationHashSeed in config-network.properties ──────────────
    // After symbol-bootstrap config (especially with --upgrade), config-network.properties
    // may still hold an old genesis hash from a previous bootstrap run.  When the user
    // applied a Join-Network config the correct hash is already in np.nemesisGenerationHashSeed.
    // We enforce it here so the catapult server always boots with the right hash.
    //
    // This is safe for own-network nodes too: backfillMosaicIds just set
    // np.nemesisGenerationHashSeed = bootstrap-generated hash (same value that's
    // already in config-network.properties), so the patch is idempotent.
    const targetGenHash = (np.nemesisGenerationHashSeed as string | undefined)?.trim()?.toUpperCase();
    if (targetGenHash) {
      const patchGenHashFile = (cfgPath: string): void => {
        if (!fs.existsSync(cfgPath)) return;
        let cfgContent = fs.readFileSync(cfgPath, 'utf-8');
        const m = cfgContent.match(/^generationHashSeed\s*=\s*(\S+)/m);
        if (!m) return;
        const existing = m[1].trim().toUpperCase();
        if (existing === targetGenHash) return;   // already correct — no-op
        cfgContent = cfgContent.replace(
          /^(generationHashSeed\s*=\s*)\S+/m,
          `$1${targetGenHash}`,
        );
        fs.writeFileSync(cfgPath, cfgContent, 'utf-8');
        broadcastLog(`[GenerationHash] Corrected generationHashSeed: ${existing} → ${targetGenHash}\n`);
      };
      for (const nodeName of fs.readdirSync(nodesDir)) {
        for (const configDir of ['server-config', 'broker-config']) {
          patchGenHashFile(path.join(nodesDir, nodeName, configDir, 'resources', 'config-network.properties'));
        }
      }
      // gateways/ may not exist yet (created in Step 4 compose), but patch if present
      const gwDirForHash = path.join(targetDir, 'gateways');
      if (fs.existsSync(gwDirForHash)) {
        for (const gwName of fs.readdirSync(gwDirForHash)) {
          patchGenHashFile(path.join(gwDirForHash, gwName, 'api-node-config', 'config-network.properties'));
        }
      }
    }

    fs.writeFileSync(PRESET_PATH, yaml.dump(doc, { lineWidth: 120, noRefs: true, quotingType: "'", forceQuotes: false }), 'utf-8');
    broadcastLog('[MosaicID] ✅ Backfilled MosaicIDs and network properties to custom-preset.yml\n');
  } catch (e: any) {
    broadcastLog(`[MosaicID] ⚠️ Failed to backfill: ${e.message}\n`);
  }
}

// ---------------------------------------------------------------------------
// Inject CUSTOM_CONFIG_PATCHES [chain] properties into the REST gateway's own
// config-network.properties copy (gateways/<gw>/api-node-config/), which
// symbol-bootstrap's `compose` step generates SEPARATELY from the node config.
// symbol-rest's GET /network/properties returns the whole [chain] section
// verbatim (ini.parse passthrough), so once the key is present here it becomes
// discoverable from the network. Must run AFTER compose. Only postGenPatches
// (custom keys) are injected — never the version's internal V3 defaults.
// ---------------------------------------------------------------------------
function applySavedCustomConfigValues(targetDir: string, version: CatapultVersionDef): void {
  if (!version.postGenPatches?.length) return;
  const values = version.id === 'custom-public-bnl'
    ? Object.assign({}, ...version.postGenPatches.map(p => p.props))
    : fs.existsSync(UI_META_PATH) ? parseJsonFile(UI_META_PATH).customConfigValues ?? {} : {};
  const roots: string[] = [];
  const nodes = path.join(targetDir, 'nodes');
  if (fs.existsSync(nodes)) for (const name of fs.readdirSync(nodes))
    for (const role of ['server', 'broker']) roots.push(path.join(nodes, name, `${role}-config/resources`));
  const gateways = path.join(targetDir, 'gateways');
  if (fs.existsSync(gateways)) for (const name of fs.readdirSync(gateways))
    roots.push(path.join(gateways, name, 'api-node-config'));
  for (const root of roots) for (const patch of version.postGenPatches) {
    const file = path.join(root, patch.file);
    if (!fs.existsSync(file)) continue;
    let content = fs.readFileSync(file, 'utf8');
    const original = content;
    for (const key of Object.keys(patch.props)) {
      const value = String(values[key] ?? '').trim();
      if (!value) continue;
      content = upsertIniSectionProperty(content, patch.section, key, value).content;
    }
    if (content !== original) {
      fs.writeFileSync(file, content, 'utf8');
      broadcastLog(`[CustomConfig] Applied saved settings to ${path.relative(targetDir, file)}\n`);
    }
  }
}

function patchGatewayCustomConfigs(targetDir: string, version: CatapultVersionDef) {
  const patches = (version.postGenPatches ?? []).filter(
    (p) => p.file === 'config-network.properties',
  );
  if (patches.length === 0) return;

  const gwRoot = path.join(targetDir, 'gateways');
  if (!fs.existsSync(gwRoot)) return;

  for (const gwName of fs.readdirSync(gwRoot)) {
    const cfgPath = path.join(gwRoot, gwName, 'api-node-config', 'config-network.properties');
    if (!fs.existsSync(cfgPath)) continue;

    let content = fs.readFileSync(cfgPath, 'utf-8');
    const original = content;

    for (const patch of patches) {
      for (const [key, value] of Object.entries(patch.props)) {
        const keyRegex = new RegExp(`^\\s*${key}\\s*=`, 'm');
        if (keyRegex.test(content)) {
          // Key present — update its value so REST reflects the current setting.
          content = content.replace(
            new RegExp(`^(\\s*${key}\\s*=).*$`, 'm'),
            `$1 ${value}`.trimEnd(),
          );
          continue;
        }
        const sectionIdx = content.indexOf(patch.section);
        if (sectionIdx === -1) continue;
        const afterSection = content.slice(sectionIdx);
        const nextSection = afterSection.search(/\n\[(?!\s*$)/);
        const insertPos = nextSection !== -1 ? sectionIdx + nextSection : content.length;
        content =
          content.slice(0, insertPos).trimEnd() +
          `\n${key} = ${value}\n` +
          (nextSection !== -1 ? '\n' : '') +
          content.slice(insertPos).trimStart();
      }
    }

    if (content !== original) {
      fs.writeFileSync(cfgPath, content, 'utf-8');
      broadcastLog(`[CustomConfig] Injected custom [chain] props into gateway ${gwName} (now visible via REST /network/properties)\n`);
    }
  }
}

function patchGeneratedConfigs(targetDir: string, version: CatapultVersionDef, basePreset?: string) {
  const isLikelyIniConfigFile = (filename: string): boolean =>
    filename.endsWith('.properties') || filename.endsWith('.ini');

  const findMalformedIniLine = (content: string): string | null => {
    const malformed = content
      .split(/\r?\n/)
      .find((line) => {
        const trimmed = line.trim();
        if (!trimmed) return false;
        if (trimmed.startsWith('#') || trimmed.startsWith(';')) return false;
        if (trimmed.startsWith('[') && trimmed.endsWith(']')) return false;
        return !trimmed.includes('=');
      });
    return malformed ?? null;
  };

  const safeWritePatchedConfig = (
    configPath: string,
    fileName: string,
    before: string,
    after: string,
    contextLabel: string,
  ): boolean => {
    if (before === after) return false;

    if (isLikelyIniConfigFile(fileName)) {
      const malformed = findMalformedIniLine(after);
      if (malformed) {
        broadcastLog(`[Patch] ⚠️ Skip write (malformed line) ${contextLabel}: ${malformed}\n`);
        try {
          fs.writeFileSync(configPath, before, 'utf-8');
        } catch {
          // Best effort rollback
        }
        return false;
      }
    }

    fs.writeFileSync(configPath, after, 'utf-8');
    return true;
  };

  // Keep version defaults here as well. Official fork heights are
  // synchronized later from source node network properties.
  // postGenPatches (CUSTOM_CONFIG_PATCHES) are applied here — to generated
  // files only — and are deliberately NOT applied to mustache templates.
  const patches = [...version.configPatches, ...(version.postGenPatches ?? [])];
  const removePropsSet = version.removeProps ?? [];
  const nodesDir = path.join(targetDir, 'nodes');
  if (!fs.existsSync(nodesDir)) return;

  for (const nodeName of fs.readdirSync(nodesDir)) {
    for (const configDir of ['server-config', 'broker-config']) {

      // --- Add missing properties ---
      for (const patch of patches) {
        const configPath = path.join(
          nodesDir, nodeName,
          configDir, 'resources', patch.file,
        );
        if (!fs.existsSync(configPath)) continue;

        let content = fs.readFileSync(configPath, 'utf-8');
        const originalContent = content;
        let patched = false;

        for (const [key, defaultValue] of Object.entries(patch.props)) {
          const regex = new RegExp(`^\\s*${key}\\s*=`, 'm');
          if (!regex.test(content)) {
            const sectionIdx = content.indexOf(patch.section);
            if (sectionIdx === -1) continue;

            const afterSection = content.slice(sectionIdx);
            const nextSection = afterSection.search(/\n\[(?!\s*$)/);
            const insertPos = nextSection !== -1
              ? sectionIdx + nextSection
              : content.length;

            content =
              content.slice(0, insertPos).trimEnd() +
              `\n${key} = ${defaultValue}\n` +
              (nextSection !== -1 ? '\n' : '') +
              content.slice(insertPos).trimStart();
            patched = true;
          } else {
            // If key exists but value is empty, repair it with default.
            const emptyLineRegex = new RegExp(`^(\\s*${key}\\s*=)\\s*$`, 'm');
            if (String(defaultValue).trim() && emptyLineRegex.test(content)) {
              content = content.replace(emptyLineRegex, `$1 ${defaultValue}`);
              patched = true;
              broadcastLog(`[Patch] Repaired empty property '${key}' in ${nodeName}/${configDir}/${patch.file}\n`);
            }
          }
        }

        if (patched) {
          const wrote = safeWritePatchedConfig(
            configPath,
            patch.file,
            originalContent,
            content,
            `${nodeName}/${configDir}/${patch.file}`,
          );
          if (!wrote) continue;
          broadcastLog(`[Patch] Fixed ${patch.section} in ${nodeName}/${configDir}/${patch.file}\n`);
        }
      }

      // --- Remove stale properties from a previous version ---
      for (const rmSet of removePropsSet) {
        const configPath = path.join(
          nodesDir, nodeName,
          configDir, 'resources', rmSet.file,
        );
        if (!fs.existsSync(configPath)) continue;

        let content = fs.readFileSync(configPath, 'utf-8');
        const originalContent = content;
        let removed = false;
        for (const key of rmSet.keys) {
          const regex = new RegExp(`^\\s*${key}\\s*=.*\\r?\\n?`, 'gm');
          if (regex.test(content)) {
            content = content.replace(regex, '');
            removed = true;
            broadcastLog(`[Patch] Removed stale property '${key}' from ${nodeName}/${configDir}/${rmSet.file}\n`);
          }
        }
        if (removed) {
          const wrote = safeWritePatchedConfig(
            configPath,
            rmSet.file,
            originalContent,
            content,
            `${nodeName}/${configDir}/${rmSet.file}`,
          );
          if (!wrote) continue;
        }
      }
    }
  }

  // -----------------------------------------------------------------------
  // Patch rest.json: apiNode.host "node" → "api-node-0"
  // symbol-bootstrap sets host to "node" but docker-compose uses the actual
  // service name "api-node-0".  We also need to add an alias in docker-compose.
  // The simpler fix is to patch rest.json so it matches the service name.
  // -----------------------------------------------------------------------
  const gatewaysDir = path.join(targetDir, 'gateways');
  if (fs.existsSync(gatewaysDir)) {
    let desiredApiNodeHost = 'api-node-0';
    try {
      const composePath = path.join(targetDir, 'docker', 'docker-compose.yml');
      if (fs.existsSync(composePath)) {
        const doc = yaml.load(fs.readFileSync(composePath, 'utf-8')) as any;
        const services = doc?.services ?? {};
        if (services['api-node-0']) desiredApiNodeHost = 'api-node-0';
        else if (services['node']) desiredApiNodeHost = 'node';
      }
    } catch {
      // keep fallback
    }

    for (const gwName of fs.readdirSync(gatewaysDir)) {
      const restJsonPath = path.join(gatewaysDir, gwName, 'rest.json');
      if (!fs.existsSync(restJsonPath)) continue;
      try {
        const restConfig = JSON.parse(fs.readFileSync(restJsonPath, 'utf-8'));
        if (restConfig.apiNode?.host && restConfig.apiNode.host !== desiredApiNodeHost) {
          const oldHost = restConfig.apiNode.host;
          restConfig.apiNode.host = desiredApiNodeHost;
          fs.writeFileSync(restJsonPath, JSON.stringify(restConfig, null, 2), 'utf-8');
          broadcastLog(`[Patch] rest.json apiNode.host: "${oldHost}" → "${desiredApiNodeHost}"\n`);
        }
      } catch (e: any) {
        broadcastLog(`[Patch] Warning: could not patch ${restJsonPath}: ${e.message}\n`);
      }
    }
  }
}

// =============================================================================
// Peer discovery — fetch peers from the source node and write peers-*.json
// =============================================================================

/** Convert numeric roles bitmask to a comma-separated string */
function rolesToString(roles: number): string {
  const parts: string[] = [];
  if (roles & 1) parts.push('Peer');
  if (roles & 2) parts.push('Api');
  if (roles & 4) parts.push('Voting');
  return parts.length > 0 ? parts.join(',') : 'Peer';
}

interface PeerEntry {
  publicKey: string;
  endpoint: { host: string; port: number };
  metadata: { name: string; roles: string };
}

function dedupePeerEntries(entries: PeerEntry[]): PeerEntry[] {
  const byKey = new Set<string>();
  const byEndpoint = new Set<string>();
  const out: PeerEntry[] = [];
  for (const entry of entries) {
    const endpointKey = `${entry.endpoint.host}:${entry.endpoint.port}`;
    if (entry.publicKey && byKey.has(entry.publicKey)) continue;
    if (byEndpoint.has(endpointKey)) continue;
    if (entry.publicKey) byKey.add(entry.publicKey);
    byEndpoint.add(endpointKey);
    out.push(entry);
  }
  return out;
}

/**
 * Count knownPeers in the generated peers-p2p.json of any node.
 *
 * catapult only pulls chain data over OUTBOUND connections to knownPeers, so a
 * node whose peer list is empty can never sync no matter how many peers reach
 * it.  Used to turn that dead-end into a Start failure instead of a node that
 * comes up "successfully" and then sits at the same height forever.
 */
function countConfiguredP2pPeers(targetDir: string): number {
  const nodesDir = path.join(targetDir, 'nodes');
  if (!fs.existsSync(nodesDir)) return 0;
  let total = 0;
  try {
    for (const nodeName of fs.readdirSync(nodesDir)) {
      const file = path.join(nodesDir, nodeName, 'server-config', 'resources', 'peers-p2p.json');
      if (!fs.existsSync(file)) continue;
      const doc = parseJsonFile(file) as { knownPeers?: unknown[] };
      if (Array.isArray(doc?.knownPeers)) total += doc.knownPeers.length;
    }
  } catch { /* treat unreadable peer files as "no peers" */ }
  return total;
}

function writePeerFiles(targetDir: string, p2pPeers: PeerEntry[], apiPeers: PeerEntry[], infoMessage: string): void {
  const p2pJson = JSON.stringify({
    _info: infoMessage,
    knownPeers: p2pPeers,
  }, null, 2);

  const apiJson = JSON.stringify({
    _info: infoMessage,
    knownPeers: apiPeers,
  }, null, 2);

  const nodesDir = path.join(targetDir, 'nodes');
  if (!fs.existsSync(nodesDir)) {
    broadcastLog(`[Peers] ⚠️  No nodes directory found at ${nodesDir}\n`);
    return;
  }

  let filesWritten = 0;
  for (const nodeName of fs.readdirSync(nodesDir)) {
    for (const configDir of ['server-config', 'broker-config']) {
      const resourcesDir = path.join(nodesDir, nodeName, configDir, 'resources');
      if (!fs.existsSync(resourcesDir)) continue;

      const p2pPath = path.join(resourcesDir, 'peers-p2p.json');
      const apiPath = path.join(resourcesDir, 'peers-api.json');

      if (fs.existsSync(p2pPath)) {
        fs.writeFileSync(p2pPath, p2pJson, 'utf-8');
        filesWritten++;
      }
      if (fs.existsSync(apiPath)) {
        fs.writeFileSync(apiPath, apiJson, 'utf-8');
        filesWritten++;
      }
    }
  }

  broadcastLog(`[Peers] ✅ Wrote ${filesWritten} peer files (${p2pPeers.length} p2p, ${apiPeers.length} api peers)\n`);
}

function readManualPeerUrlsFromPreset(presetPath: string): string[] {
  try {
    if (!fs.existsSync(presetPath)) return [];
    const doc = yaml.load(fs.readFileSync(presetPath, 'utf-8')) as Record<string, unknown>;
    const nodes = doc?.nodes;
    if (!Array.isArray(nodes)) return [];

    const urls = new Set<string>();
    for (const node of nodes as Record<string, unknown>[]) {
      const raw = node?.peerNodeUrls;
      if (typeof raw !== 'string') continue;
      for (const part of raw.split(/[\n,]/)) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        urls.add(trimmed);
      }
    }
    return [...urls];
  } catch {
    return [];
  }
}

function normalizePeerRestUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

function readExistingPeers(targetDir: string): { p2p: PeerEntry[]; api: PeerEntry[] } {
  const nodesDir = path.join(targetDir, 'nodes');
  if (!fs.existsSync(nodesDir)) return { p2p: [], api: [] };

  for (const nodeName of fs.readdirSync(nodesDir)) {
    const resourcesDir = path.join(nodesDir, nodeName, 'server-config', 'resources');
    const p2pPath = path.join(resourcesDir, 'peers-p2p.json');
    const apiPath = path.join(resourcesDir, 'peers-api.json');
    if (!fs.existsSync(p2pPath) && !fs.existsSync(apiPath)) continue;

    const read = (filePath: string): PeerEntry[] => {
      try {
        if (!fs.existsSync(filePath)) return [];
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as { knownPeers?: PeerEntry[] };
        return Array.isArray(parsed.knownPeers) ? parsed.knownPeers : [];
      } catch {
        return [];
      }
    };

    return {
      p2p: read(p2pPath),
      api: read(apiPath),
    };
  }

  return { p2p: [], api: [] };
}

async function fetchPeerEntriesFromManualUrls(urls: string[]): Promise<PeerEntry[]> {
  const collected: PeerEntry[] = [];

  for (const rawUrl of urls) {
    const base = normalizePeerRestUrl(rawUrl);
    if (!base) continue;
    let parsedHost = '';
    try {
      parsedHost = new URL(base).hostname;
    } catch {
      broadcastLog(`[Peers] ⚠️  Invalid peer URL: ${rawUrl}\n`);
      continue;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const r = await fetch(`${base}/node/info`, { signal: controller.signal });
      if (!r.ok) {
        broadcastLog(`[Peers] ⚠️  ${base}/node/info returned HTTP ${r.status}\n`);
        continue;
      }
      const nodeInfo = await r.json() as Record<string, any>;
      const entry: PeerEntry = {
        publicKey: String(nodeInfo.publicKey ?? ''),
        endpoint: {
          host: parsedHost,
          port: Number(nodeInfo.port ?? 7900),
        },
        metadata: {
          name: String(nodeInfo.friendlyName || parsedHost),
          roles: rolesToString(Number(nodeInfo.roles ?? 1)),
        },
      };
      if (!entry.publicKey || !entry.endpoint.host) {
        broadcastLog(`[Peers] ⚠️  Skipping ${base} (missing publicKey/host)\n`);
        continue;
      }
      collected.push(entry);
    } catch (e: any) {
      broadcastLog(`[Peers] ⚠️  Could not fetch peer from ${base}: ${e.message}\n`);
    } finally {
      clearTimeout(timeout);
    }
  }

  return dedupePeerEntries(collected);
}

async function replacePeerFilesFromUrls(targetDir: string, urls: string[], infoMessage: string): Promise<boolean> {
  const fetched = await fetchPeerEntriesFromManualUrls(urls);
  if (fetched.length === 0) return false;

  const p2pPeers = dedupePeerEntries(fetched.filter((p) => p.metadata.roles.includes('Peer')));
  const apiOnly = fetched.filter((p) => p.metadata.roles.includes('Api'));
  const apiPeers = dedupePeerEntries(apiOnly.length > 0 ? apiOnly : fetched);

  writePeerFiles(targetDir, p2pPeers, apiPeers, infoMessage);
  return true;
}

async function fetchOfficialNetworkPeerUrls(basePreset: string): Promise<string[]> {
  const networkIdentifier = basePreset === 'testnet'
    ? 152
    : basePreset === 'mainnet'
      ? 104
      : 0;
  if (!networkIdentifier) return [];

  const endpoints = basePreset === 'testnet'
    ? [
        'https://testnet.symbol.services/nodes?limit=100',
        'https://symbol.services/nodes?network=testnet&limit=100',
      ]
    : [
        'https://symbol.services/nodes?network=mainnet&limit=100',
      ];

  for (const endpoint of endpoints) {
    try {
      const res = await fetch(endpoint);
      if (!res.ok) {
        broadcastLog(`[Peers] ⚠️  Official nodes API returned HTTP ${res.status}: ${endpoint}\n`);
        continue;
      }

      const data = await res.json() as any;
      const rows = Array.isArray(data)
        ? data
        : Array.isArray(data?.data)
          ? data.data
          : [];

      const urls = new Set<string>();
      for (const row of rows) {
        if (typeof row === 'object' && row) {
          const nid = Number(row.networkIdentifier ?? row?.network?.identifier ?? 0);
          if (nid && nid !== networkIdentifier) continue;
        }

        const host = typeof row === 'string'
          ? row
          : String(row?.host || row?.endpoint?.host || '').trim();
        if (!host) continue;
        urls.add(`http://${host}:3000`);
      }

      if (urls.size > 0) {
        broadcastLog(`[Peers] ✅ Fetched official ${basePreset} nodes from ${endpoint} (${urls.size})\n`);
        return [...urls];
      }
    } catch (e: any) {
      broadcastLog(`[Peers] ⚠️  Failed to fetch official node list from ${endpoint}: ${e.message}\n`);
    }
  }

  return [];
}

async function fetchOfficialNetworkForkHeights(basePreset: string): Promise<Record<string, string>> {
  const peerUrls = await fetchOfficialNetworkPeerUrls(basePreset);
  for (const url of peerUrls) {
    try {
      // Official nodes serve plain HTTP on :3000 and HTTPS on :3001.
      const base = url.replace(/\/+$/, '');
      const networkUrl = base.endsWith(':3000')
        ? `${base.replace(/^http:/, 'https:').replace(/:3000$/, ':3001')}/network/properties`
        : `${base}/network/properties`;
      const response = await fetch(networkUrl);
      if (!response.ok) continue;
      const data = await response.json() as Record<string, any>;
      const forkHeights = (data?.forkHeights ?? {}) as Record<string, unknown>;
      const normalized: Record<string, string> = {};
      for (const [key, value] of Object.entries(forkHeights)) {
        const text = String(value ?? '').trim();
        if (text) normalized[key] = text;
      }
      if (Object.keys(normalized).length > 0) {
        broadcastLog(`[Network] ✅ Fetched official ${basePreset} fork heights from ${url}\n`);
        return normalized;
      }
    } catch {
      // Try next peer
    }
  }
  return {};
}

function getOfficialForkHeightsFallback(basePreset: string): Record<string, string> {
  if (basePreset === 'testnet') {
    return {
      uniqueAggregateTransactionHash: "2'742'000",
      ...vrfForkHeightsPatch('testnet').props,
    };
  }
  if (basePreset === 'mainnet') {
    return {
      totalVotingBalanceCalculationFix: "528'000",
      treasuryReissuance: "689'761",
      strictAggregateTransactionHash: "1'690'500",
      skipSecretLockUniquenessChecks: "3'191'538",
      skipSecretLockExpirations: "3'197'860, 3'197'866",
      forceSecretLockExpirations: "3'197'458, 3'197'781",
      uniqueAggregateTransactionHash: "4'759'100",
      ...vrfForkHeightsPatch('mainnet').props,
    };
  }
  return {};
}

function patchForkHeightsInGeneratedConfigs(targetDir: string, forkHeights: Record<string, string>): void {
  const nodesDir = path.join(targetDir, 'nodes');
  if (!fs.existsSync(nodesDir)) return;

  const patchFile = (filePath: string): boolean => {
    if (!fs.existsSync(filePath)) return false;
    let content = fs.readFileSync(filePath, 'utf-8');
    let changed = false;
    for (const [key, value] of Object.entries(forkHeights)) {
      const regex = new RegExp(`^(${key}[ \\t]*=[ \\t]*).*$`, 'm');
      if (regex.test(content)) {
        const next = content.replace(regex, `$1${value}`);
        if (next !== content) {
          content = next;
          changed = true;
          broadcastLog(`[Network] fork_heights.${key} -> ${value} in ${path.relative(targetDir, filePath)}\n`);
        }
      }
    }
    if (changed) fs.writeFileSync(filePath, content, 'utf-8');
    return changed;
  };

  for (const nodeName of fs.readdirSync(nodesDir)) {
    for (const configDir of ['server-config', 'broker-config']) {
      patchFile(path.join(nodesDir, nodeName, configDir, 'resources', 'config-network.properties'));
    }
  }

  const gatewaysDir = path.join(targetDir, 'gateways');
  if (fs.existsSync(gatewaysDir)) {
    for (const gwName of fs.readdirSync(gatewaysDir)) {
      patchFile(path.join(gatewaysDir, gwName, 'api-node-config', 'config-network.properties'));
    }
  }
}

async function mergeManualPeerUrlsIntoPeerFiles(targetDir: string, manualUrls: string[]): Promise<void> {
  if (manualUrls.length === 0) return;
  broadcastLog(`[Peers] Fetching manual peers from ${manualUrls.length} URL(s)...\n`);

  const fetched = await fetchPeerEntriesFromManualUrls(manualUrls);
  if (fetched.length === 0) {
    broadcastLog('[Peers] ⚠️  No valid peers fetched from manual URLs\n');
    return;
  }

  const existing = readExistingPeers(targetDir);
  // NOTE: fetched entries come FIRST so that a changed key for the same
  //       endpoint (peer rebuilt with new keypair) overwrites the stale entry.
  const mergedP2p = dedupePeerEntries([
    ...fetched.filter((p) => p.metadata.roles.includes('Peer')),
    ...existing.p2p,
  ]);
  const mergedApi = dedupePeerEntries([
    ...fetched.filter((p) => p.metadata.roles.includes('Api')),
    ...existing.api,
  ]);

  writePeerFiles(
    targetDir,
    mergedP2p,
    mergedApi,
    'this file contains a list of peers — auto-generated from source/manual peers',
  );
}

/**
 * For each peer in the generated peers-p2p.json / peers-api.json, try to
 * fetch their live public key from their REST endpoint (port 3000) and
 * update the file if the key has changed.
 *
 * This handles the common case where a peer was rebuilt (docker compose
 * build --no-cache + new symbol-bootstrap run) and got a new node keypair,
 * while the local peers-p2p.json still holds the old key → Verify_Error.
 *
 * Non-fatal: if a peer's REST is unreachable the existing key is kept.
 */
async function refreshLivePeerKeys(targetDir: string): Promise<void> {
  const existing = readExistingPeers(targetDir);
  const allPeers = dedupePeerEntries([...existing.p2p, ...existing.api]);

  if (allPeers.length === 0) return;

  broadcastLog(`[Peers] 🔑 Refreshing live public keys for ${allPeers.length} configured peer(s)...\n`);

  let anyUpdated = false;
  const keyUpdates = new Map<string, string>(); // oldKey → newKey

  for (const peer of allPeers) {
    const host = peer.endpoint.host;
    if (!host) continue;

    const restUrl = `http://${host}:3000`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5_000);

    try {
      const r = await fetch(`${restUrl}/node/info`, { signal: controller.signal });
      if (!r.ok) {
        broadcastLog(`[Peers] ⚠️  ${restUrl}/node/info → HTTP ${r.status}, keeping existing key\n`);
        continue;
      }
      const nodeInfo = await r.json() as Record<string, any>;
      const liveKey = String(nodeInfo.publicKey ?? '').toUpperCase();
      const existingKey = (peer.publicKey ?? '').toUpperCase();

      if (!liveKey) continue;

      if (liveKey !== existingKey) {
        broadcastLog(
          `[Peers] 🔄 ${host}: key changed ${existingKey.slice(0, 8)}... → ${liveKey.slice(0, 8)}...\n`,
        );
        keyUpdates.set(existingKey, liveKey);
        anyUpdated = true;
      } else {
        broadcastLog(`[Peers] ✓  ${host}: key unchanged\n`);
      }
    } catch (e: any) {
      broadcastLog(`[Peers] ⚠️  ${restUrl} unreachable (${e.message}) — keeping existing key\n`);
    } finally {
      clearTimeout(timeout);
    }
  }

  if (!anyUpdated) {
    broadcastLog('[Peers] ✅ All peer keys are up-to-date\n');
    return;
  }

  const applyUpdates = (peers: PeerEntry[]): PeerEntry[] =>
    peers.map((p) => ({
      ...p,
      publicKey: keyUpdates.get((p.publicKey ?? '').toUpperCase()) ?? p.publicKey,
    }));

  writePeerFiles(
    targetDir,
    applyUpdates(existing.p2p),
    applyUpdates(existing.api),
    'this file contains a list of peers — keys refreshed from live nodes',
  );

  broadcastLog(`[Peers] ✅ Peer key refresh complete — ${keyUpdates.size} key(s) updated\n`);
}

/**
 * Fetch /node/info and /node/peers from the source node URL, then build and
 * overwrite peers-p2p.json and peers-api.json for every node in the target.
 */
async function fetchAndWritePeerFiles(targetDir: string, sourceNodeUrl: string): Promise<boolean> {
  const base = sourceNodeUrl.replace(/\/+$/, '');
  broadcastLog(`[Peers] Fetching peer info from ${base} ...\n`);

  const fetchJson = async (urlPath: string) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const r = await fetch(`${base}${urlPath}`, { signal: controller.signal });
      if (!r.ok) throw new Error(`HTTP ${r.status} from ${urlPath}`);
      return r.json();
    } finally {
      clearTimeout(timeout);
    }
  };

  // Fetch source node info, peers, and network properties
  let nodeInfo: Record<string, any>;
  let remotePeers: Record<string, any>[];
  let networkProps: Record<string, any>;
  try {
    [nodeInfo, remotePeers, networkProps] = await Promise.all([
      fetchJson('/node/info'),
      fetchJson('/node/peers').catch(() => []),
      fetchJson('/network/properties').catch(() => ({})),
    ]);
    if (!Array.isArray(remotePeers)) remotePeers = [];
  } catch (err: any) {
    broadcastLog(`[Peers] ⚠️  Could not fetch from source node: ${err.message}\n`);
    return false;
  }

  // Derive the host of the source node from the URL
  let sourceHost: string;
  try {
    const parsed = new URL(base);
    sourceHost = parsed.hostname;
  } catch {
    broadcastLog(`[Peers] ⚠️  Could not parse source URL hostname\n`);
    return false;
  }

  // Build the source node as a peer entry
  const sourceEntry: PeerEntry = {
    publicKey: String(nodeInfo.publicKey ?? ''),
    endpoint: {
      host: sourceHost,
      port: Number(nodeInfo.port ?? 7900),
    },
    metadata: {
      name: String(nodeInfo.friendlyName || sourceHost),
      roles: rolesToString(Number(nodeInfo.roles ?? 1)),
    },
  };

  // Build entries from /node/peers
  const peerEntries: PeerEntry[] = remotePeers
    .filter((p: any) => p.publicKey && (p.host || p.endpoint?.host))
    .map((p: any) => ({
      publicKey: String(p.publicKey),
      endpoint: {
        host: String(p.host ?? p.endpoint?.host ?? ''),
        port: Number(p.port ?? p.endpoint?.port ?? 7900),
      },
      metadata: {
        name: String(p.friendlyName ?? p.metadata?.name ?? ''),
        roles: typeof p.roles === 'number'
          ? rolesToString(p.roles)
          : String(p.metadata?.roles ?? 'Peer'),
      },
    }))
    .filter((e: PeerEntry) => e.endpoint.host && e.publicKey);

  // Deduplicate by publicKey — source node first
  const seen = new Set<string>();
  const allPeers: PeerEntry[] = [];
  for (const entry of [sourceEntry, ...peerEntries]) {
    if (!entry.publicKey || seen.has(entry.publicKey)) continue;
    seen.add(entry.publicKey);
    allPeers.push(entry);
  }

  broadcastLog(`[Peers] Source node: ${sourceHost}:${sourceEntry.endpoint.port} (${sourceEntry.metadata.roles})\n`);
  broadcastLog(`[Peers] Discovered ${peerEntries.length} additional peers, total unique: ${allPeers.length}\n`);

  // Split into p2p peers (has Peer role) and api peers (has Api role)
  const p2pPeers = allPeers.filter((p) => p.metadata.roles.includes('Peer'));
  const apiPeers = allPeers.filter((p) => p.metadata.roles.includes('Api'));

  writePeerFiles(
    targetDir,
    p2pPeers,
    apiPeers,
    'this file contains a list of peers — auto-generated from source node',
  );

  const nodesDir = path.join(targetDir, 'nodes');

  // -----------------------------------------------------------------------
  // Patch config-network.properties with ALL values from the source node.
  // symbol-bootstrap -p testnet uses the public testnet defaults; we need
  // to overwrite [network], [chain], and every [plugin:*] section with the
  // custom network's actual values so that the nemesis block validation
  // computes the correct AccountStateCache / importance statistics.
  // -----------------------------------------------------------------------
  const networkOverrides: Record<string, string> = {};

  // Helper: strip Symbol thousands-separator ticks (e.g. "8'998'999" → "8'998'999")
  // The REST API returns values with Unicode tick (\u0027) that we keep as-is
  // because the config file uses the same format.
  const addOverrides = (section: Record<string, any>) => {
    for (const [key, value] of Object.entries(section)) {
      if (key === 'dummy') continue; // skip dummy plugin triggers
      const strVal = String(value).trim();
      if (strVal) networkOverrides[key] = strVal;
    }
  };

  // [network] section
  const srcNetwork = (networkProps.network ?? {}) as Record<string, string>;
  addOverrides(srcNetwork);

  // [chain] section – critical for harvestingMosaicId, currencyMosaicId,
  // minHarvesterBalance, totalChainImportance, etc.
  const srcChain = (networkProps.chain ?? {}) as Record<string, string>;
  addOverrides(srcChain);

  // [plugin:*] sections
  const srcPlugins = (networkProps.plugins ?? {}) as Record<string, Record<string, string>>;
  for (const [, pluginProps] of Object.entries(srcPlugins)) {
    if (pluginProps && typeof pluginProps === 'object') {
      addOverrides(pluginProps);
    }
  }

  // [fork_heights] section — e.g. strictAggregateTransactionHash
  const srcForkHeights = (networkProps.forkHeights ?? {}) as Record<string, string>;
  addOverrides(srcForkHeights);

  if (Object.keys(networkOverrides).length > 0) {
    broadcastLog(`[Network] Patching ${Object.keys(networkOverrides).length} properties from source node...\n`);

    // Helper: patch a single config-network.properties file
    const patchFile = (filePath: string, label: string): boolean => {
      if (!fs.existsSync(filePath)) return false;
      let content = fs.readFileSync(filePath, 'utf-8');
      let changed = false;
      for (const [key, value] of Object.entries(networkOverrides)) {
        const regex = new RegExp(`^(${key}[ \\t]*=[ \\t]*).*$`, 'm');
        if (regex.test(content)) {
          content = content.replace(regex, `$1${value}`);
          changed = true;
        }
      }
      if (changed) {
        fs.writeFileSync(filePath, content, 'utf-8');
        broadcastLog(`[Network] ✅ Patched ${label}\n`);
      }
      return changed;
    };

    let propsPatched = 0;

    // 1) Patch nodes/*/server-config & broker-config
    for (const nodeName of fs.readdirSync(nodesDir)) {
      for (const configDir of ['server-config', 'broker-config']) {
        const configPath = path.join(nodesDir, nodeName, configDir, 'resources', 'config-network.properties');
        if (patchFile(configPath, `${nodeName}/${configDir}/config-network.properties`)) propsPatched++;
      }
    }

    // 2) Patch gateways/*/api-node-config  (REST gateway also needs matching identity)
    const gatewaysDir = path.join(targetDir, 'gateways');
    if (fs.existsSync(gatewaysDir)) {
      for (const gwName of fs.readdirSync(gatewaysDir)) {
        const gwConfig = path.join(gatewaysDir, gwName, 'api-node-config', 'config-network.properties');
        if (patchFile(gwConfig, `gateways/${gwName}/api-node-config/config-network.properties`)) propsPatched++;
      }
    }

    if (propsPatched === 0) {
      broadcastLog(`[Network] ⚠️  No config-network.properties files were patched\n`);
    }
  }

  return true;
}

/**
 * Write config-inflation.properties from the schedule stored in .ui-meta.json.
 *
 * Split out of fetchAndWritePeerFiles(): the schedule is read from a local file,
 * so gating it on the source node being reachable meant a correctly configured
 * schedule was silently dropped whenever the source happened to be down — the
 * exact failure this setting exists to prevent.
 */
function patchInflationConfig(targetDir: string): void {
  const nodesDir = path.join(targetDir, 'nodes');
  if (!fs.existsSync(nodesDir)) return;

  // -----------------------------------------------------------------------
  // Patch config-inflation.properties:
  //   - For public networks (testnet/mainnet): KEEP the inflation schedule
  //     generated by symbol-bootstrap because it contains hundreds of entries
  //     that define harvesting rewards.  Without these, importance calculation
  //     at the first importanceGrouping boundary block (e.g. block 5760)
  //     will produce a hash mismatch (Failure_Core_Importance_Block_Mismatch).
  //   - For custom/private networks: use the user-defined inflation schedule
  //     from the UI (stored in .ui-meta.json). Falls back to zero-inflation
  //     if no custom entries are configured.
  // -----------------------------------------------------------------------
  let isPublicNetwork = false;
  let customInflationEntries: { startHeight: number; amount: string }[] = [];
  try {
    if (fs.existsSync(UI_META_PATH)) {
      const meta = parseJsonFile(UI_META_PATH);
      const preset = (meta.preset ?? '').toLowerCase();
      if (preset === 'testnet' || preset === 'mainnet') {
        isPublicNetwork = true;
      }
      if (Array.isArray(meta.inflation)) {
        customInflationEntries = meta.inflation;
      }
    }
  } catch { /* ignore */ }

  if (isPublicNetwork) {
    broadcastLog(`[Network] ℹ️  Public network detected – keeping original config-inflation.properties\n`);
  } else {
    // Build config-inflation.properties from custom entries (or default zero-inflation)
    let inflationContent = '[inflation]\n\n';
    if (customInflationEntries.length > 0) {
      // Sort by height and format each entry
      const sorted = [...customInflationEntries].sort((a, b) => a.startHeight - b.startHeight);
      for (const entry of sorted) {
        inflationContent += `starting-at-height-${entry.startHeight} = ${entry.amount}\n`;
      }
    } else {
      inflationContent += 'starting-at-height-2 = 0\n';
    }

    let inflationPatched = 0;

    for (const nodeName of fs.readdirSync(nodesDir)) {
      for (const configDir of ['server-config', 'broker-config']) {
        const inflPath = path.join(nodesDir, nodeName, configDir, 'resources', 'config-inflation.properties');
        if (fs.existsSync(inflPath)) {
          fs.writeFileSync(inflPath, inflationContent, 'utf-8');
          inflationPatched++;
        }
      }
    }

    if (inflationPatched > 0) {
      const entryCount = customInflationEntries.length || 1;
      broadcastLog(`[Network] ✅ config-inflation.properties を更新 (${entryCount} entries, ${inflationPatched} files)\n`);
    }
  }
}

// =============================================================================
// Patch config-node.properties: trustedHosts & localNetworks must include the
// Docker network subnet so the REST gateway (running in a sibling container)
// is treated as a local/trusted connection.  symbol-bootstrap only sets
// "127.0.0.1" by default — the REST container connects from 172.20.0.x.
//
// IMPORTANT – catapult's config::IsLocalHost() performs a **prefix-match**
// (std::memcmp on the raw string), NOT CIDR parsing.
//   "172.20.0.0/24" (13 chars) can never match "172.20.0.25" (11 chars)
//   because the host string is shorter than the pattern.
// We must convert CIDR → prefix form  ("172.20.0.0/24" → "172.20.0.")
// so that any IP in the subnet is correctly recognised as local and the
// banning bypass in DispatcherService works.
// =============================================================================

/** Convert a CIDR subnet string to a prefix suitable for catapult's
 *  IsLocalHost() prefix-match.  e.g. "172.20.0.0/24" → "172.20.0." */
function cidrToPrefix(cidr: string): string {
  const m = cidr.match(/^([\d.]+)\/(\d+)$/);
  if (!m) return cidr;                       // not CIDR – return as-is
  const octets = m[1].split('.');
  const fullOctets = Math.floor(parseInt(m[2], 10) / 8);
  if (fullOctets >= 4) return m[1];          // /32 – exact IP
  return octets.slice(0, fullOctets).join('.') + '.';
}

function patchLocalNetworks(targetDir: string) {
  const nodesDir = path.join(targetDir, 'nodes');
  if (!fs.existsSync(nodesDir)) return;

  // Public presets may generate multi-line trustedHosts/localNetworks values.
  // Rewriting them with a single-line regex can corrupt INI parsing.
  let isPublicNetwork = false;
  try {
    if (fs.existsSync(UI_META_PATH)) {
      const meta = parseJsonFile(UI_META_PATH);
      const preset = String(meta?.preset ?? '').toLowerCase();
      if (preset === 'testnet' || preset === 'mainnet') {
        isPublicNetwork = true;
      }
    }
  } catch {
    // Ignore metadata read failures and continue with conservative defaults.
  }
  if (isPublicNetwork) {
    broadcastLog('[Patch] Skipping localNetworks/trustedHosts patch for public preset (testnet/mainnet)\n');
    return;
  }

  // In Docker Host Mode, catapult runs directly on the host network.
  // There is no Docker DNAT, so the Docker subnet prefix is not needed.
  // REST gateway still runs on the bridge network and connects to catapult
  // via host.docker.internal — no localNetworks entry needed for that.
  const hostMode = isDockerHostMode();
  if (hostMode) {
    broadcastLog('[HostMode] Skipping Docker subnet localNetworks/trustedHosts patch (host network mode)\n');
  }

  // Read the Docker subnet from docker-compose.yml (default 172.20.0.0/24)
  let subnet = '172.20.0.0/24';
  const composePath = path.join(targetDir, 'docker', 'docker-compose.yml');
  if (fs.existsSync(composePath)) {
    const composeContent = fs.readFileSync(composePath, 'utf-8');
    const subnetMatch = composeContent.match(/subnet:\s*(\S+)/);
    if (subnetMatch) subnet = subnetMatch[1];
  }

  const prefix = cidrToPrefix(subnet);   // e.g. "172.20.0."

  // ── In Host Mode, skip adding Docker subnet prefix ──
  // When catapult runs with network_mode: host, there is no Docker bridge
  // network.  Peers connect via the real host IP, so the 172.20.0.x prefix
  // is meaningless.  REST gateway still runs on the bridge network and
  // connects to catapult via host.docker.internal; catapult sees this as
  // 127.0.0.1, which is already in the default localNetworks/trustedHosts.
  if (!hostMode) {
    let patched = 0;
    for (const nodeName of fs.readdirSync(nodesDir)) {
      for (const configDir of ['server-config', 'broker-config']) {
        const configPath = path.join(nodesDir, nodeName, configDir, 'resources', 'config-node.properties');
        if (!fs.existsSync(configPath)) continue;

        let content = fs.readFileSync(configPath, 'utf-8');
        const originalContent = content;
        let changed = false;

        // Both trustedHosts and localNetworks need the Docker subnet prefix.
        //
        // trustedHosts: REST gateway (172.20.0.x) connects to catapult without
        //   a full peer auth handshake.  Required for REST to work.
        //
        // localNetworks: REST gateway shares the same TLS cert as api-node-0 (same
        //   identity key by design).  When the REST gateway connects, catapult must
        //   classify it as "@_local_" (self-connection) to avoid an "in use identity
        //   key" rejection.  This ONLY works if the connection comes from a
        //   localNetworks-classified range.
        //
        // Peer identity conflict (join-PC through Docker DNAT):
        //   When an external peer connects via the host's mapped port (e.g. :7900),
        //   Docker DNAT rewrites the source IP to the bridge gateway (172.20.0.1).
        //   With nodeEqualityStrategy = host, BOTH the local node AND the external
        //   peer are "@_local_" → "in use identity key" rejection.
        //   Fix: nodeEqualityStrategy = public-key (patched in config-network.properties
        //   below).  With public-key, the external peer's different public key makes
        //   it a distinct node even when its host is "@_local_".
        for (const key of ['trustedHosts', 'localNetworks']) {
          // If the value spans continuation lines, do not touch it here.
          const multilineRegex = new RegExp(`^${key}[ \\t]*=[ \\t]*.*\\n[ \\t]+\\S+`, 'm');
          if (multilineRegex.test(content)) {
            broadcastLog(`[Patch] Skip ${nodeName}/${configDir}: ${key} appears multiline; leaving original value intact\n`);
            continue;
          }

          const regex = new RegExp(`^(${key}[ \\t]*=[ \\t]*)(.*)$`, 'm');
          const match = content.match(regex);
          if (!match) continue;

          let val = match[2].trim();

          // Replace CIDR notation → prefix notation (idempotent)
          if (val.includes(subnet)) {
            val = val.replace(subnet, prefix);
            changed = true;
          }
          // Ensure the prefix is present
          if (!val.includes(prefix)) {
            val = val ? `${val}, ${prefix}` : prefix;
            changed = true;
          }

          if (changed) {
            content = content.replace(regex, (_, keyPart: string) => `${keyPart}${val}`);
          }
        }

        if (changed) {
          // Safety net: reject write if a non-comment/non-section line has no '='.
          const malformed = content
            .split(/\r?\n/)
            .find((line) => {
              const trimmed = line.trim();
              if (!trimmed) return false;
              if (trimmed.startsWith('#') || trimmed.startsWith(';')) return false;
              if (trimmed.startsWith('[') && trimmed.endsWith(']')) return false;
              return !trimmed.includes('=');
            });

          if (malformed) {
            content = originalContent;
            broadcastLog(`[Patch] ⚠️ Detected malformed property line after patch in ${nodeName}/${configDir}; rolling back this file\n`);
            broadcastLog(`[Patch] ⚠️ Malformed line: ${malformed}\n`);
            continue;
          }

          fs.writeFileSync(configPath, content, 'utf-8');
          patched++;
          broadcastLog(`[Patch] Patched trustedHosts/localNetworks → prefix "${prefix}" in ${nodeName}/${configDir}\n`);
        }
      }
    }
    if (patched > 0) {
      broadcastLog(`[Patch] ✅ trustedHosts/localNetworks patched in ${patched} config files\n`);
    }
  }

  // ── Patch nodeEqualityStrategy in config-network.properties ──────────────
  // When an external peer (join-PC) connects to this node via the host's mapped
  // port, Docker DNAT rewrites the source IP to the bridge gateway (172.20.0.1).
  // This IP is inside localNetworks, so catapult labels that connection "@_local_".
  // With nodeEqualityStrategy = host (the default), catapult rejects the peer
  // because the "@_local_" host slot is already occupied by the local node itself.
  // With nodeEqualityStrategy = public-key, each peer is identified by its key,
  // not by host.  The external peer has a different key from the local node, so
  // it is accepted as a new peer even though its host resolves to "@_local_".
  // (The REST gateway, which shares the same key as the local node, is still
  // accepted because same key + same host = self-connection, no conflict.)
  //
  // The user can explicitly select "host" on the Nodes page (fixed-IP setups);
  // that choice is stored in custom-preset.yml and must be honoured here —
  // only default to public-key when the preset does not specify a strategy.
  let desiredStrategy = 'public-key';
  try {
    const presetDocNES = yaml.load(fs.readFileSync(PRESET_PATH, 'utf-8')) as Record<string, unknown>;
    const npNES = presetDocNES?.networkProperties as Record<string, unknown> | undefined;
    const s = String(npNES?.nodeEqualityStrategy ?? '').trim();
    if (s === 'host' || s === 'public-key') desiredStrategy = s;
  } catch { /* keep public-key default */ }

  const patchStrategyFile = (cfgPath: string, label: string): void => {
    if (!fs.existsSync(cfgPath)) return;
    let c = fs.readFileSync(cfgPath, 'utf-8');
    const m = c.match(/^(nodeEqualityStrategy[ \t]*=[ \t]*)(\S+)/m);
    if (!m) return;
    if (m[2].trim() === desiredStrategy) return;
    c = c.replace(/^(nodeEqualityStrategy[ \t]*=[ \t]*)\S+/m, `$1${desiredStrategy}`);
    fs.writeFileSync(cfgPath, c, 'utf-8');
    broadcastLog(`[Patch] nodeEqualityStrategy = ${desiredStrategy} in ${label}\n`);
  };

  for (const nodeName of fs.readdirSync(nodesDir)) {
    for (const configDir of ['server-config', 'broker-config']) {
      patchStrategyFile(
        path.join(nodesDir, nodeName, configDir, 'resources', 'config-network.properties'),
        `${nodeName}/${configDir}`,
      );
    }
  }
  // Also patch gateways (api-node-config copy)
  const gwDirNES = path.join(targetDir, 'gateways');
  if (fs.existsSync(gwDirNES)) {
    for (const gw of fs.readdirSync(gwDirNES)) {
      patchStrategyFile(
        path.join(gwDirNES, gw, 'api-node-config', 'config-network.properties'),
        `gateways/${gw}`,
      );
    }
  }
}

// =============================================================================
// Ensure the REST gateway's TLS cert directory has COPIES of the api-node's
// cert files.  This is the standard symbol-bootstrap configuration: REST and
// api-node share the same CA, so the REST gateway's identity key (CA public
// key extracted from the TLS chain) matches the api-node's.
//
// Combined with the localNetworks prefix fix, the REST gateway's host is
// mapped to "_local_" by NodeContainerSubscriberAdapter, and because the
// identity key is the same as the local node's own, the NodeDataContainer
// accepts the connection (same identity at same host = no conflict).
//
// This also means the banning bypass in DispatcherService fires for the
// REST gateway (it is recognised as a local host), so even if a bad
// transaction is pushed through the REST API, the gateway won't be banned.
// =============================================================================
function generateRestGatewayCert(targetDir: string, _forceRegen = false) {
  const gatewaysDir = path.join(targetDir, 'gateways');
  if (!fs.existsSync(gatewaysDir)) return;

  for (const gwName of fs.readdirSync(gatewaysDir)) {
    const certDir = path.join(gatewaysDir, gwName, 'api-node-config', 'cert');
    if (!fs.existsSync(certDir)) {
      fs.mkdirSync(certDir, { recursive: true });
    }

    const apiCertDir = resolveNodeCertDir(targetDir);
    if (!fs.existsSync(apiCertDir)) {
      broadcastLog(`[Cert] ⚠️  API-node cert dir not found, skipping REST cert sync\n`);
      continue;
    }

    // Files that the REST gateway needs (same as api-node)
    const certFiles = ['ca.cert.pem', 'node.key.pem', 'node.crt.pem'];
    let copied = 0;

    for (const file of certFiles) {
      const src = path.join(apiCertDir, file);
      const dst = path.join(certDir, file);
      if (!fs.existsSync(src)) continue;

      // Copy if destination is missing or differs
      const srcBuf = fs.readFileSync(src);
      if (!fs.existsSync(dst) || !srcBuf.equals(fs.readFileSync(dst))) {
        fs.writeFileSync(dst, srcBuf);
        copied++;
      }
    }

    // Also copy node.full.crt.pem as node.crt.pem if node.crt.pem wasn't
    // available but the full chain cert exists.
    const fullCrtSrc = path.join(apiCertDir, 'node.full.crt.pem');
    const crtDst = path.join(certDir, 'node.crt.pem');
    if (!fs.existsSync(crtDst) && fs.existsSync(fullCrtSrc)) {
      fs.copyFileSync(fullCrtSrc, crtDst);
      copied++;
    }

    // Clean up leftover files from previous separate-CA approach
    for (const stale of ['rest-ca.key.pem', 'rest-ca.cert.pem',
                          'rest-ca.cert.srl', 'node.csr.pem']) {
      const p = path.join(certDir, stale);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }

    if (copied > 0) {
      broadcastLog(`[Cert] ✅ Synced ${copied} cert file(s) from api-node-0 → ${gwName}\n`);
    } else {
      broadcastLog(`[Cert] ${gwName} certs already in sync with api-node-0\n`);
    }
  }
}

// =============================================================================
// Nemesis block reconstruction from source node REST API
// =============================================================================

function writeUint64LE(value: string | number): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(value));
  return buf;
}
function writeUint32LE(value: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(value);
  return buf;
}
function writeUint16LE(value: number): Buffer {
  const buf = Buffer.alloc(2);
  buf.writeUInt16LE(value);
  return buf;
}
function hexToBuffer(hex: string): Buffer {
  return Buffer.from(hex, 'hex');
}
/** Convert a hex-encoded uint64 (big-endian display) → little-endian Buffer */
function hexUint64ToLE(hex: string): Buffer {
  const buf = Buffer.from(hex.padStart(16, '0'), 'hex');
  return Buffer.from([...buf].reverse());
}
/** Pad buffer to next 8-byte boundary with zeros */
function padTo8(buf: Buffer): Buffer {
  const r = buf.length % 8;
  return r === 0 ? buf : Buffer.concat([buf, Buffer.alloc(8 - r)]);
}

function serializeBlockHeader(b: Record<string, any>): Buffer {
  return Buffer.concat([
    writeUint32LE(b.size), writeUint32LE(0),                           // size + reserved
    hexToBuffer(b.signature),                                           // 64
    hexToBuffer(b.signerPublicKey), writeUint32LE(0),                   // 32 + reserved
    Buffer.from([b.version, b.network]),                                // 1+1
    writeUint16LE(b.type),                                              // 2
    writeUint64LE(b.height), writeUint64LE(b.timestamp),                // 8+8
    writeUint64LE(b.difficulty),                                        // 8
    hexToBuffer(b.proofGamma),                                          // 32
    hexToBuffer(b.proofVerificationHash),                               // 16
    hexToBuffer(b.proofScalar),                                         // 32
    hexToBuffer(b.previousBlockHash),                                   // 32
    hexToBuffer(b.transactionsHash),                                    // 32
    hexToBuffer(b.receiptsHash),                                        // 32
    hexToBuffer(b.stateHash),                                           // 32
    hexToBuffer(b.beneficiaryAddress),                                  // 24
    writeUint32LE(b.feeMultiplier),                                     // 4
    // ImportanceBlock additional fields
    writeUint32LE(b.votingEligibleAccountsCount),                       // 4
    writeUint64LE(b.harvestingEligibleAccountsCount),                   // 8
    writeUint64LE(b.totalVotingBalance),                                // 8
    hexToBuffer(b.previousImportanceBlockHash),                         // 32
  ]);
}

function serializeTransaction(tx: Record<string, any>): Buffer {
  // Common outer header (128 bytes)
  const hdr = Buffer.concat([
    writeUint32LE(tx.size), writeUint32LE(0),
    hexToBuffer(tx.signature),
    hexToBuffer(tx.signerPublicKey), writeUint32LE(0),
    Buffer.from([tx.version, tx.network]),
    writeUint16LE(tx.type),
    writeUint64LE(tx.maxFee), writeUint64LE(tx.deadline),
  ]);

  let body: Buffer;
  switch (tx.type) {
    case 16718: { // NamespaceRegistration
      const nm = Buffer.from(tx.name, 'utf-8');
      body = Buffer.concat([
        tx.registrationType === 0 ? writeUint64LE(tx.duration) : hexUint64ToLE(tx.parentId),
        hexUint64ToLE(tx.id),
        Buffer.from([tx.registrationType, nm.length]),
        nm,
      ]);
      break;
    }
    case 16717: // MosaicDefinition
      body = Buffer.concat([
        hexUint64ToLE(tx.id), writeUint64LE(tx.duration),
        writeUint32LE(tx.nonce), Buffer.from([tx.flags, tx.divisibility]),
      ]);
      break;
    case 17230: // MosaicAlias
      body = Buffer.concat([hexUint64ToLE(tx.namespaceId), hexUint64ToLE(tx.mosaicId), Buffer.from([tx.aliasAction])]);
      break;
    case 16973: // MosaicSupplyChange
      body = Buffer.concat([hexUint64ToLE(tx.mosaicId), writeUint64LE(tx.delta), Buffer.from([tx.action])]);
      break;
    case 16724: { // Transfer
      const mosaics: any[] = tx.mosaics || [];
      const msg = tx.message ? hexToBuffer(tx.message) : Buffer.alloc(0);
      body = Buffer.concat([
        hexToBuffer(tx.recipientAddress),           // 24
        writeUint16LE(msg.length),                  // 2
        Buffer.from([mosaics.length]),              // 1
        writeUint32LE(0), Buffer.from([0]),         // 4+1 reserved
        ...mosaics.map((m: any) => Buffer.concat([hexUint64ToLE(m.id), writeUint64LE(m.amount)])),
        msg,
      ]);
      break;
    }
    case 16716: // AccountKeyLink
    case 16963: // VrfKeyLink
      body = Buffer.concat([hexToBuffer(tx.linkedPublicKey), Buffer.from([tx.linkAction])]);
      break;
    default:
      throw new Error(`Unknown transaction type: ${tx.type}`);
  }

  const result = Buffer.concat([hdr, body]);
  if (result.length !== tx.size) {
    throw new Error(`Tx serialization size mismatch: type=${tx.type} expected=${tx.size} got=${result.length}`);
  }
  return result;
}

/**
 * Serialize the nemesis block's receipt statements to binary for the .stmt file.
 *
 * Binary format (V2/catapult-server 1.0.3.x):
 *   uint32  numTransactionStatements
 *   uint32  numAddressResolutionStatements
 *   uint32  numMosaicResolutionStatements
 *   [TransactionStatement ...]
 *   [AddressResolution ...]
 *   [MosaicResolution ...]
 *
 * TransactionStatement:
 *   ReceiptSource { uint32 primaryId, uint32 secondaryId }
 *   uint32 numReceipts
 *   Receipt[] receipts
 *
 * Receipt:
 *   uint32 size, uint16 version, uint16 type, <body>
 *   body for type 0x2143 (Harvest_Fee / BalanceCredit):
 *     24-byte targetAddress, 8-byte mosaicId, 8-byte amount
 *
 * MosaicResolution:
 *   uint64 unresolved
 *   uint32 numEntries
 *   ResolutionEntry[] { ReceiptSource(8), uint64 resolved }
 */
function serializeNemesisStatements(txStmts: any[], mosaicResolutions: any[]): Buffer {
  const parts: Buffer[] = [];

  // Format: ReadStatements reads each group sequentially:
  //   numTxStatements(4) | txStatement1 | txStatement2 | ...
  //   numAddrResolutions(4) | addrResolution1 | ...
  //   numMosaicResolutions(4) | mosaicResolution1 | ...

  // --- Transaction statements ---
  parts.push(writeUint32LE(txStmts.length));
  for (const s of txStmts) {
    const src = s.statement.source;
    parts.push(writeUint32LE(src.primaryId));
    parts.push(writeUint32LE(src.secondaryId));
    const receipts: any[] = s.statement.receipts || [];
    parts.push(writeUint32LE(receipts.length));

    for (const r of receipts) {
      const receiptType = r.type;
      let body: Buffer;
      if (receiptType === 8515 || receiptType === 8516) {
        // BalanceCredit (0x2143) or BalanceDebit (0x2144)
        // body: targetAddress(24) + mosaicId(8) + amount(8)
        body = Buffer.concat([
          hexToBuffer(r.targetAddress),
          hexUint64ToLE(r.mosaicId),
          writeUint64LE(r.amount),
        ]);
      } else if (receiptType === 57667 || receiptType === 57603) {
        // ArtifactExpiry mosaic/namespace
        body = hexUint64ToLE(r.artifactId);
      } else {
        // Fallback: empty body
        body = Buffer.alloc(0);
      }
      const receiptSize = 4 + 2 + 2 + body.length;
      parts.push(writeUint32LE(receiptSize));
      parts.push(writeUint16LE(r.version));
      parts.push(writeUint16LE(receiptType));
      parts.push(body);
    }
  }

  // --- Address resolution statements (none for nemesis) ---
  parts.push(writeUint32LE(0));

  // --- Mosaic resolution statements ---
  parts.push(writeUint32LE(mosaicResolutions.length));
  for (const res of mosaicResolutions) {
    parts.push(hexUint64ToLE(res.statement.unresolved));
    const entries: any[] = res.statement.resolutionEntries || [];
    parts.push(writeUint32LE(entries.length));
    for (const e of entries) {
      const src = typeof e.source === 'string' ? JSON.parse(e.source.replace(/@/g, '')) : e.source;
      parts.push(writeUint32LE(src.primaryId));
      parts.push(writeUint32LE(src.secondaryId));
      parts.push(hexUint64ToLE(e.resolved));
    }
  }

  return Buffer.concat(parts);
}

/**
 * Install imported seed files from shared/seed/ into the target directory.
 * The network administrator provides these files (00001.dat, 00001.stmt,
 * hashes.dat, etc.) which are the authoritative nemesis block data.
 *
 * Expected layout in SEED_DIR:
 *   seed/
 *     index.dat            (optional – will generate if missing)
 *     proof.index.dat      (optional – will generate if missing)
 *     00000/
 *       00001.dat          (REQUIRED – nemesis block element)
 *       00001.stmt         (REQUIRED – nemesis receipt statements)
 *       hashes.dat         (REQUIRED – entityHash + generationHash)
 *       00001.proof        (optional)
 *       proof.heights.dat  (optional)
 */
async function installImportedSeed(targetDir: string, seedOnly = false): Promise<void> {
  const seedSrc = path.join(SEED_DIR, '00000');
  const requiredFiles = ['00001.dat', '00001.stmt', 'hashes.dat'];
  for (const f of requiredFiles) {
    if (!fs.existsSync(path.join(seedSrc, f))) {
      throw new Error(`Missing required seed file: 00000/${f}`);
    }
  }

  const elementBuf = fs.readFileSync(path.join(seedSrc, '00001.dat'));
  const stmtBuf = fs.readFileSync(path.join(seedSrc, '00001.stmt'));
  const seedState = buildNemesisSeedState(elementBuf);
  const hashesBuf = seedState.hashes;

  broadcastLog(`[Nemesis] Imported seed: 00001.dat=${elementBuf.length}B, 00001.stmt=${stmtBuf.length}B, hashes.dat=${hashesBuf.length}B\n`);

  // --- Write seed files ---
  const seedBase = path.join(targetDir, 'nemesis', 'seed');
  const seedDir  = path.join(seedBase, '00000');
  fs.mkdirSync(seedDir, { recursive: true });

  fs.writeFileSync(path.join(seedDir, '00001.dat'), elementBuf);
  fs.writeFileSync(path.join(seedDir, '00001.stmt'), stmtBuf);
  fs.writeFileSync(path.join(seedDir, 'hashes.dat'), hashesBuf);

  // The imported package is a genesis seed, not a chain snapshot.
  fs.writeFileSync(path.join(seedDir, '00001.proof'), seedState.proof);
  for (const opt of ['proof.heights.dat']) {
    const src = path.join(seedSrc, opt);
    if (fs.existsSync(src)) fs.writeFileSync(path.join(seedDir, opt), fs.readFileSync(src));
  }

  // index.dat
  fs.writeFileSync(path.join(seedBase, 'index.dat'), seedState.index);

  // proof.index.dat — must be exactly 48 bytes (FinalizationStatistics)
  const proofIndexBuf = seedState.proofIndex;
  broadcastLog('[Nemesis] Starting synchronization from nemesis (epoch 1, height 1)\n');
  fs.writeFileSync(path.join(seedBase, 'proof.index.dat'), proofIndexBuf);

  // Fast Sync validates the seed before installing its staged chain. Writing
  // raw genesis into data here would conflict with batched storage settings.
  if (seedOnly) return;

  // --- Patch data/00000/ inside each node directory ---
  // Catapult block files are named by block height: 00001.dat = genesis block.
  // No 800-byte offset header – write raw block element data.

  const nodesDir = path.join(targetDir, 'nodes');
  if (fs.existsSync(nodesDir)) {
    for (const nodeName of fs.readdirSync(nodesDir)) {
      const dataDir = path.join(nodesDir, nodeName, 'data');
      const dataDir00 = path.join(dataDir, '00000');
      fs.mkdirSync(dataDir00, { recursive: true });

      // Wipe stale state
      for (const staleDir of ['statedb', 'supplemental_data', 'state_hash_cache', 'commit_step']) {
        const p = path.join(dataDir, staleDir);
        if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
      }
      for (const lockFile of ['server.lock', 'broker.lock', 'recovery.lock']) {
        const p = path.join(dataDir, lockFile);
        if (fs.existsSync(p)) fs.rmSync(p, { force: true });
      }

      // Write block storage files (raw block element, no header prefix)
      // NOTE: catapult block files are named by block height: block 1 = 00001.dat
      fs.writeFileSync(path.join(dataDir00, '00001.dat'), elementBuf);
      fs.writeFileSync(path.join(dataDir00, '00001.stmt'), stmtBuf);
      fs.writeFileSync(path.join(dataDir00, 'hashes.dat'), hashesBuf);

      // Genesis proof must agree with the local finalization index.
      fs.writeFileSync(path.join(dataDir00, '00001.proof'), seedState.proof);
      const phSrc = path.join(seedSrc, 'proof.heights.dat');
      if (fs.existsSync(phSrc)) {
        fs.writeFileSync(path.join(dataDir00, 'proof.heights.dat'), fs.readFileSync(phSrc));
      }

      // data/index.dat
      fs.writeFileSync(path.join(dataDir, 'index.dat'), writeUint64LE(1));
      // data/proof.index.dat — must be exactly 48 bytes (FinalizationStatistics)
      fs.writeFileSync(path.join(dataDir, 'proof.index.dat'), proofIndexBuf);

      // Create spool directories
      for (const sDir of ['block_change', 'block_recover', 'finalization',
        'partial_transactions_change', 'state_change',
        'transaction_status', 'unconfirmed_transactions_change']) {
        fs.mkdirSync(path.join(dataDir, 'spool', sDir), { recursive: true });
      }
      fs.mkdirSync(path.join(dataDir, 'importance', 'wip'), { recursive: true });
      fs.mkdirSync(path.join(dataDir, 'statedb'), { recursive: true });
      fs.mkdirSync(path.join(dataDir, 'supplemental_data'), { recursive: true });
      fs.mkdirSync(path.join(dataDir, 'state_hash_cache'), { recursive: true });

      broadcastLog(`[Nemesis] ✅ Installed imported seed to ${nodeName}/data/00000/\n`);
    }
  }
}

/**
 * Fetch the nemesis block (block 1) from the source node and rebuild the
 * nemesis seed directory so the local node starts with the correct genesis.
 */
async function fetchAndBuildNemesisSeed(targetDir: string, sourceNodeUrl: string, seedOnly = false): Promise<void> {
  const base = sourceNodeUrl.replace(/\/+$/, '');
  const fj = async (ep: string) => {
    const r = await fetch(`${base}${ep}`);
    if (!r.ok) throw new Error(`HTTP ${r.status} from ${base}${ep}`);
    return r.json() as any;
  };

  broadcastLog(`[Nemesis] Fetching nemesis block from ${base}...\n`);

  const [blockResp, txResp, txStmtsResp, mosaicResResp] = await Promise.all([
    fj('/blocks/1'),
    fj('/transactions/confirmed?height=1&pageSize=100'),
    fj('/statements/transaction?height=1&pageSize=100'),
    fj('/statements/resolutions/mosaic?height=1&pageSize=100').catch(() => ({ data: [] })),
  ]);

  const blk = blockResp.block;
  const meta = blockResp.meta;
  const txList: any[] = (txResp.data || []).sort((a: any, b: any) => a.meta.index - b.meta.index);
  const txStmts: any[] = txStmtsResp.data || [];
  const mosaicResolutions: any[] = mosaicResResp.data || [];

  broadcastLog(`[Nemesis] Block 1: size=${blk.size}, txs=${txList.length}\n`);

  // --- Serialize block binary ---
  const headerBuf = serializeBlockHeader(blk);      // 424 bytes (ImportanceBlock)
  const txBufs: Buffer[] = [];
  for (let i = 0; i < txList.length; i++) {
    const txBuf = serializeTransaction(txList[i].transaction);
    txBufs.push(i < txList.length - 1 ? padTo8(txBuf) : txBuf);
  }
  const blockBin = Buffer.concat([headerBuf, ...txBufs]);
  if (blockBin.length !== blk.size) {
    throw new Error(`Block size mismatch: expected ${blk.size}, got ${blockBin.length}`);
  }
  broadcastLog(`[Nemesis] Block binary OK: ${blockBin.length} bytes\n`);

  // --- Assemble 00001.dat  (BlockElement format) ---
  //   block binary | entityHash(32) | generationHash(32) | uint32 numTx | (entityHash + merkleHash)*N | uint32 numRoots | roots*M
  const merkleRoots: string[] = meta.stateHashSubCacheMerkleRoots || [];
  const elemParts: Buffer[] = [
    blockBin,
    hexToBuffer(meta.hash),                   // EntityHash   (32 bytes)
    hexToBuffer(meta.generationHash),         // GenerationHash (32 bytes)
    writeUint32LE(txList.length),
  ];
  for (const t of txList) {
    elemParts.push(hexToBuffer(t.meta.hash));
    elemParts.push(hexToBuffer(t.meta.merkleComponentHash));
  }
  elemParts.push(writeUint32LE(merkleRoots.length));
  for (const r of merkleRoots) elemParts.push(hexToBuffer(r));
  const elementBuf = Buffer.concat(elemParts);
  const seedState = buildNemesisSeedState(elementBuf);

  // --- Write seed files ---
  const seedBase = path.join(targetDir, 'nemesis', 'seed');
  const seedDir  = path.join(seedBase, '00000');
  fs.mkdirSync(seedDir, { recursive: true });

  // 00001.dat
  fs.writeFileSync(path.join(seedDir, '00001.dat'), elementBuf);

  fs.writeFileSync(path.join(seedDir, 'hashes.dat'), seedState.hashes);

  // index.dat  (uint64 height = 1)
  fs.writeFileSync(path.join(seedBase, 'index.dat'), writeUint64LE(1));

  // proof.index.dat — must be exactly 48 bytes (FinalizationStatistics)
  const proofIndexBuf = seedState.proofIndex;
  fs.writeFileSync(path.join(seedBase, 'proof.index.dat'), proofIndexBuf);

  fs.writeFileSync(path.join(seedDir, '00001.proof'), seedState.proof);

  const stmtPayload = serializeNemesisStatements(txStmts, mosaicResolutions);
  fs.writeFileSync(path.join(seedDir, '00001.stmt'), stmtPayload);

  broadcastLog(`[Nemesis] ✅ Seed rebuilt: 00001.dat=${elementBuf.length}B, hashes.dat=64B\n`);

  if (seedOnly) return;

  // --- Also patch data/00000/ inside each node directory ---
  //   Catapult block files are named by block height: 00001.dat = block 1 (genesis).
  //   We write raw block element data (no 800-byte offset header).
  const datBlock = elementBuf;  // raw block element, no header
  const datHashes = seedState.hashes;

  const nodesDataDir = path.join(targetDir, 'nodes');
  broadcastLog(`[Nemesis] Checking nodesDataDir: ${nodesDataDir} exists=${fs.existsSync(nodesDataDir)}\n`);
  if (fs.existsSync(nodesDataDir)) {
    for (const nodeName of fs.readdirSync(nodesDataDir)) {
      const nodeDir = path.join(nodesDataDir, nodeName);
      const dataDir = path.join(nodeDir, 'data');
      const dataDir00 = path.join(dataDir, '00000');
      broadcastLog(`[Nemesis] Checking ${dataDir00} exists=${fs.existsSync(dataDir00)}\n`);

      // Create the full data directory structure if missing
      fs.mkdirSync(dataDir00, { recursive: true });

      const hashPath = path.join(dataDir00, 'hashes.dat');

      // ── Wipe stale state that was seeded from the base-preset nemesis ──
      // symbol-bootstrap config (without --upgrade) populated data/ with
      // public-testnet nemesis state.  We are about to overwrite 00000.dat
      // with the custom-network nemesis, so any RocksDB / supplemental state
      // generated from the old nemesis must be removed.  catapult.recovery
      // will recreate them on first boot from the correct nemesis block.
      for (const staleDir of ['statedb', 'supplemental_data', 'state_hash_cache', 'commit_step']) {
        const p = path.join(dataDir, staleDir);
        if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
      }
      // Also remove any lock files that may linger
      for (const lockFile of ['server.lock', 'broker.lock', 'recovery.lock']) {
        const p = path.join(dataDir, lockFile);
        if (fs.existsSync(p)) fs.rmSync(p, { force: true });
      }

      // Write block files: named by block height (block 1 = 00001.dat), no 800-byte header
      fs.writeFileSync(path.join(dataDir00, '00001.dat'), datBlock);
      fs.writeFileSync(hashPath, datHashes);

      // 00001.stmt – raw statement payload (no 800-byte header)
      const stmtBuf = stmtPayload;
      fs.writeFileSync(path.join(dataDir00, '00001.stmt'), stmtBuf);

      // 00001.proof – finalization proof entry (no 800-byte header)
      fs.writeFileSync(path.join(dataDir00, '00001.proof'), seedState.proof);

      // data/index.dat  (uint64 = 1 = current chain height)
      fs.writeFileSync(path.join(dataDir, 'index.dat'), writeUint64LE(1));
      // data/proof.index.dat — must be exactly 48 bytes (FinalizationStatistics)
      fs.writeFileSync(path.join(dataDir, 'proof.index.dat'), proofIndexBuf);

      // Create spool directories (needed by broker)
      for (const sDir of ['block_change', 'block_recover', 'finalization',
        'partial_transactions_change', 'state_change',
        'transaction_status', 'unconfirmed_transactions_change']) {
        fs.mkdirSync(path.join(dataDir, 'spool', sDir), { recursive: true });
      }

      // Create importance directory
      fs.mkdirSync(path.join(dataDir, 'importance', 'wip'), { recursive: true });

      // Create statedb directory (RocksDB – catapult.recovery populates it from nemesis)
      fs.mkdirSync(path.join(dataDir, 'statedb'), { recursive: true });

      // Create supplemental_data directory
      fs.mkdirSync(path.join(dataDir, 'supplemental_data'), { recursive: true });

      // Create state_hash_cache directory
      fs.mkdirSync(path.join(dataDir, 'state_hash_cache'), { recursive: true });

      broadcastLog(`[Nemesis] ✅ Patched ${nodeName}/data/00000/ (dat=${datBlock.length}B, stmt=${stmtBuf.length}B)\n`);
    }
  }
}

// =============================================================================
// Command execution engine
// =============================================================================

function runBootstrapCommand(
  command: string,
  args: string[],
  options?: { stateWhileRunning?: NetworkStatus['state']; stateOnSuccess?: NetworkStatus['state'] }
) {
  return new Promise<number>((resolve, reject) => {
    const fullCmd = `symbol-bootstrap ${command} ${redactBootstrapArgs(args).join(' ')}`;
    broadcastLog(`\n[CMD] > ${fullCmd}\n`);
    broadcastLog(`[CMD] (target: ${TARGET_DIR})\n`);

    networkStatus.lastCommand = fullCmd;
    networkStatus.lastCommandTime = new Date().toISOString();
    networkStatus.state = options?.stateWhileRunning ?? 'starting';
    broadcastStatus();

    // Always inject --target so every sub-command (config / compose / run / stop)
    // uses the DinD-safe path.  Also rewrite relative -c paths to absolute.
    const resolvedArgs = [...args];
    if (!resolvedArgs.includes('-t') && !resolvedArgs.includes('--target')) {
      resolvedArgs.push('-t', TARGET_DIR);
    }
    // Convert relative custom-preset path to absolute so it works from any CWD
    const cIdx = resolvedArgs.indexOf('-c');
    if (cIdx !== -1 && cIdx + 1 < resolvedArgs.length) {
      const cVal = resolvedArgs[cIdx + 1];
      if (!path.isAbsolute(cVal)) {
        resolvedArgs[cIdx + 1] = path.join(SHARED_DIR, cVal);
      }
    }

    // The binary is installed by the Dockerfile (git clone → /opt/symbol-bootstrap,
    // symlinked into /usr/local/bin). If it is missing the image is broken; say so
    // rather than silently downloading a different symbol-bootstrap from the
    // registry and generating a network with it.
    const invocation = resolveBootstrapInvocation();
    const bootstrapCmd = invocation.cmd;
    if (!fs.existsSync(bootstrapCmd)) {
      const msg = `❌ symbol-bootstrap not found at ${bootstrapCmd} — rebuild the manager image`;
      broadcastLog(`[CMD] ${msg}\n`);
      networkStatus.state = 'error';
      broadcastStatus();
      reject(new Error(msg));
      return;
    }
    const bootstrapArgs = [...invocation.prefixArgs, command, ...resolvedArgs];

    // Both quick and full starts reach this point after configuration generation.
    // Bootstrap RunService reads this compose file for `up`; do not wait until
    // after startup to fix limits, because automatic recovery runs immediately.
    if (command === 'run') {
      try {
        fastSync.preserveInstalledStorage();
        nodeRuntime.apply();
        broadcastLog(`[Runtime] Catapult nofile=${nodeRuntime.settings().nofile}; logging settings applied before startup.\n`);
      } catch (e: any) {
        networkStatus.state = 'error';
        broadcastStatus();
        reject(new Error(`Runtime settings could not be applied: ${e.message}`));
        return;
      }
    }

    // CWD must be '/' because symbol-bootstrap internally does
    //   path.join(process.cwd(), target)  — in ComposeService
    // but also uses `target` directly     — in RunService.
    // If CWD were '/app/shared', join('/app/shared', '/opt/symbol-target')
    // becomes '/app/shared/opt/symbol-target' (wrong).
    // With CWD='/', join('/', '/opt/symbol-target') = '/opt/symbol-target' (correct).
    const cp = spawn(bootstrapCmd, bootstrapArgs, {
      cwd: '/',
      env: { ...process.env, FORCE_COLOR: '0' },
      shell: false,
    });

    activeProcess = cp;
    networkStatus.pid = cp.pid ?? null;

    const stdoutLog = secretLogFilter(args, broadcastLog);
    const stderrLog = secretLogFilter(args, broadcastLog);
    cp.stdout?.on('data', (data: Buffer) => {
      stdoutLog(data.toString());
    });

    cp.stderr?.on('data', (data: Buffer) => {
      stderrLog(data.toString());
    });

    cp.on('close', (code) => {
      stdoutLog('', true);
      stderrLog('', true);
      activeProcess = null;
      networkStatus.pid = null;

      if (code === 0) {
        networkStatus.state = options?.stateOnSuccess ?? 'running';
        broadcastLog(`[CMD] Process exited successfully (code 0)\n`);
      } else {
        networkStatus.state = 'error';
        broadcastLog(`[CMD] Process exited with code ${code}\n`);
      }
      broadcastStatus();

      if (code === 0) resolve(code);
      else reject(new Error(`Command failed with code ${code}`));
    });

    cp.on('error', (err) => {
      activeProcess = null;
      networkStatus.pid = null;
      networkStatus.state = 'error';
      broadcastLog(`[CMD] Error: ${err.message}\n`);
      broadcastStatus();
      reject(err);
    });
  });
}

// Resolve the certificate dir of the primary catapult node.  The node dir
// is "api-node-0" for custom networks but "node" for official presets, so
// prefer api-node-0 and fall back to any node dir that has a cert/.
function resolveNodeCertDir(targetDir: string): string {
  const nodesDir = path.join(targetDir, 'nodes');
  const preferred = path.join(nodesDir, 'api-node-0', 'cert');
  if (fs.existsSync(preferred) || !fs.existsSync(nodesDir)) return preferred;
  try {
    for (const d of fs.readdirSync(nodesDir)) {
      const certDir = path.join(nodesDir, d, 'cert');
      if (fs.existsSync(certDir)) return certDir;
    }
  } catch { /* fall through */ }
  return preferred;
}

// True when ANY generated node dir has stored block data.  Two gotchas:
//   - The node dir name depends on the preset: the UI names it "api-node-0"
//     for custom networks, but official presets (testnet/mainnet, run
//     without -c) generate a dir literally named "node".
//   - The first block file name differs too: custom networks store the
//     nemesis as 00001.dat, while official-preset nodes store 00000.dat.
// So look for ANY NNNNN.dat block file instead of a hardcoded path.  An
// empty data/00000/ dir from a failed run still counts as "no data", which
// is required so --upgrade doesn't skip nemgen on a dataless target.
function anyNodeDataExists(targetDir: string): boolean {
  const nodesDir = path.join(targetDir, 'nodes');
  if (!fs.existsSync(nodesDir)) return false;
  try {
    return fs.readdirSync(nodesDir).some((d) => {
      const blockDir = path.join(nodesDir, d, 'data', '00000');
      if (!fs.existsSync(blockDir)) return false;
      return fs.readdirSync(blockDir).some((f) => /^\d{5}\.dat$/.test(f));
    });
  } catch {
    return false;
  }
}

// Install delegated-harvester files staged by /api/restore into the
// generated node data dirs.  Must run after `symbol-bootstrap config`
// because nodes/ does not exist at restore time.  The entries stay
// decryptable because addresses.yml (same node keys) is restored alongside.
function installPendingHarvesters(targetDir: string): void {
  const pendingDir = path.join(targetDir, '.pending-harvesters');
  if (!fs.existsSync(pendingDir)) return;
  try {
    const nodesDir = path.join(targetDir, 'nodes');
    if (!fs.existsSync(nodesDir)) return; // config has not run yet — keep staged
    const generatedDirs = fs.readdirSync(nodesDir).filter((d) =>
      fs.statSync(path.join(nodesDir, d)).isDirectory());
    if (generatedDirs.length === 0) return;
    for (const backupNode of fs.readdirSync(pendingDir)) {
      const src = path.join(pendingDir, backupNode, 'harvesters.dat');
      if (!fs.existsSync(src)) continue;
      // Prefer the same node name; fall back to the first generated dir —
      // node dir names differ between custom ("api-node-0") and official
      // ("node") presets.
      const destNode = generatedDirs.includes(backupNode) ? backupNode : generatedDirs[0];
      const destDataDir = path.join(nodesDir, destNode, 'data');
      fs.mkdirSync(destDataDir, { recursive: true });
      fs.copyFileSync(src, path.join(destDataDir, 'harvesters.dat'));
      broadcastLog(`[Restore] 🌾 Installed harvesters.dat → ${destNode}/data/ (delegators carried over)\n`);
    }
    fs.rmSync(pendingDir, { recursive: true, force: true });
  } catch (e: any) {
    broadcastLog(`[Restore] ⚠️ harvesters.dat install failed (non-fatal): ${e.message}\n`);
  }
}

// Install block data + MongoDB staged by a full-backup /api/restore.
// Must run after `symbol-bootstrap config` (and after the nemesis seed
// steps) so the generated nodes/ layout exists and nothing overwrites the
// restored chain afterwards.  Renames are instant — staging lives on the
// same filesystem as the target.
async function installPendingRestoreData(targetDir: string): Promise<void> {
  const pendingDir = path.join(targetDir, '.pending-restore');
  if (!fs.existsSync(pendingDir)) return;
  try {
    const { execSync } = await import('child_process');
    // MongoDB — replace wholesale (REST index matching the block store)
    const dbSrc = path.join(pendingDir, 'databases');
    if (fs.existsSync(dbSrc)) {
      const dbDst = path.join(targetDir, 'databases');
      fs.rmSync(dbDst, { recursive: true, force: true });
      fs.renameSync(dbSrc, dbDst);
      // The official mongo image drops privileges to the "mongodb" user
      // (uid/gid 999) even when the compose service says user '0:0', and
      // WiredTiger opens files with O_NOATIME — which fails with EPERM
      // unless the process OWNS the files.  Restored files are root-owned
      // (extracted by this backend), so hand them to the mongo user.
      try {
        execSync(`chown -R 999:999 "${dbDst}"`, { timeout: 300_000, stdio: 'pipe' });
      } catch (e: any) {
        broadcastLog(`[Restore] ⚠️ databases chown warning: ${e.message}\n`);
      }
      broadcastLog('[Restore] 📦 Installed databases/ (MongoDB restored)\n');
    }
    // Block data: blockdata/<backup-node> → nodes/<matched-node>/data
    const bdSrc = path.join(pendingDir, 'blockdata');
    const nodesDir = path.join(targetDir, 'nodes');
    if (fs.existsSync(bdSrc) && fs.existsSync(nodesDir)) {
      const generatedDirs = fs.readdirSync(nodesDir).filter((d) =>
        fs.statSync(path.join(nodesDir, d)).isDirectory());
      for (const backupNode of fs.readdirSync(bdSrc)) {
        const src = path.join(bdSrc, backupNode);
        if (!fs.statSync(src).isDirectory()) continue;
        // Node dir names differ between custom ("api-node-0") and official
        // ("node") presets — same alias handling as harvesters.
        const destNode = generatedDirs.includes(backupNode) ? backupNode : generatedDirs[0];
        if (!destNode) continue;
        const dataDst = path.join(nodesDir, destNode, 'data');
        fs.rmSync(dataDst, { recursive: true, force: true });
        fs.renameSync(src, dataDst);
        broadcastLog(`[Restore] 📦 Installed block data → ${destNode}/data (chain height preserved)\n`);
      }
    }
    fs.rmSync(pendingDir, { recursive: true, force: true });
  } catch (e: any) {
    broadcastLog(`[Restore] ⚠️ Block data install failed (non-fatal): ${e.message}\n`);
  }
}

// Load the nodes list from custom-preset.yml (empty array on any failure).
function loadPresetNodes(): Array<Record<string, unknown>> {
  try {
    if (!fs.existsSync(PRESET_PATH)) return [];
    const presetDoc = yaml.load(fs.readFileSync(PRESET_PATH, 'utf-8')) as Record<string, unknown>;
    const nodes = presetDoc?.nodes as Array<Record<string, unknown>> | undefined;
    return Array.isArray(nodes) ? nodes : [];
  } catch {
    return [];
  }
}

// Resolve the best matching preset node entry for a generated node dir.
// Official presets generate a dir literally named "node" while the UI names
// its node "api-node-0", so fall back through the known aliases.
function resolvePresetNodeEntry(
  presetNodes: Array<Record<string, unknown>>,
  nodeName: string,
): Record<string, unknown> {
  return presetNodes.find((n) => String(n.name || '') === nodeName)
    ?? presetNodes.find((n) => String(n.name || '') === 'api-node-0')
    ?? presetNodes.find((n) => String(n.name || '') === 'node')
    ?? presetNodes[0]
    ?? ({} as Record<string, unknown>);
}

// Read a property value from an INI section (null when section/key missing).
function readIniSectionProperty(iniContent: string, section: string, propKey: string): string | null {
  const sectionIndex = iniContent.indexOf(section);
  if (sectionIndex === -1) return null;
  const nextSectionMatch = iniContent.slice(sectionIndex + section.length).match(/\n\[[^\]]+\]/);
  const sectionEnd = nextSectionMatch
    ? sectionIndex + section.length + nextSectionMatch.index!
    : iniContent.length;
  const body = iniContent.slice(sectionIndex, sectionEnd);
  const m = body.match(new RegExp(`^${propKey}[ \\t]*=[ \\t]*(.*)$`, 'm'));
  return m ? m[1].trim() : null;
}

// Sync mutable node settings from custom-preset.yml to generated config files.
// This is required when the start flow skips/changes bootstrap config inputs
// (e.g. official presets without -c) so UI-edited node fields still apply.
function syncMutableNodeSettingsFromPreset(targetDir: string): void {
  try {
    const presetNodes = loadPresetNodes();

    const nodesDirSync = path.join(targetDir, 'nodes');
    if (!fs.existsSync(nodesDirSync)) return;
    const availableNodeDirs = fs.readdirSync(nodesDirSync).filter((d) => fs.existsSync(path.join(nodesDirSync, d, 'server-config', 'resources', 'config-node.properties')));

    // Process all generated node dirs so required properties are present even
    // when preset nodes are missing or use a different alias.
    for (const nodeName of availableNodeDirs) {
      const nodeEntry = resolvePresetNodeEntry(presetNodes, nodeName);

      const configPath = path.join(nodesDirSync, nodeName, 'server-config', 'resources', 'config-node.properties');
      if (!fs.existsSync(configPath)) continue;

      let configContent = fs.readFileSync(configPath, 'utf-8');
      let patched = false;

      const mutableFields: Array<{ presetKey: string; propKey: string }> = [
        { presetKey: 'friendlyName', propKey: 'friendlyName' },
        { presetKey: 'host', propKey: 'host' },
        { presetKey: 'minFeeMultiplier', propKey: 'minFeeMultiplier' },
        { presetKey: 'maxTrackedNodes', propKey: 'maxTrackedNodes' },
        // Advertised roles (Peer,Api,Voting) — finalization sync peers are
        // selected by the Voting role, so it must follow the preset on
        // quick restart too (the full path applies it via bootstrap config).
        { presetKey: 'roles', propKey: 'roles' },
      ];

      for (const { presetKey, propKey } of mutableFields) {
        const newValue = nodeEntry[presetKey];
        if (newValue === undefined || newValue === null) continue;
        // [ \t] only — \s would match the newline of an empty value
        // (e.g. "host = ") and swallow the NEXT line (friendlyName) too.
        const regex = new RegExp(`^${propKey}[ \\t]*=[ \\t]*.*$`, 'm');
        const newLine = `${propKey} = ${newValue}`;

        if (!regex.test(configContent)) {
          // Missing top-level key: inject into [localnode] section.
          const result = upsertIniSectionProperty(configContent, '[localnode]', propKey, String(newValue));
          if (result.changed) {
            configContent = result.content;
            patched = true;
            broadcastLog(`[Patch] ${nodeName}: inserted ${newLine} into [localnode]\n`);
          }
          continue;
        }

        const oldMatch = configContent.match(regex)?.[0] || '';
        if (oldMatch !== newLine) {
          configContent = configContent.replace(regex, newLine);
          patched = true;
          broadcastLog(`[Patch] ${nodeName}: ${oldMatch} → ${newLine}\n`);
        }
      }

      // Hard requirement for catapult startup: [localnode].friendlyName.
      const fallbackFriendlyName = String(nodeEntry.friendlyName || nodeName || 'Local Node');
      const friendlyNameResult = upsertIniSectionProperty(configContent, '[localnode]', 'friendlyName', fallbackFriendlyName);
      if (friendlyNameResult.changed) {
        configContent = friendlyNameResult.content;
        patched = true;
        broadcastLog(`[Patch] ${nodeName}: ensured required localnode.friendlyName = ${fallbackFriendlyName}\n`);
      }

      if (patched) {
        fs.writeFileSync(configPath, configContent, 'utf-8');
        broadcastLog(`[Patch] config-node.properties synced for ${nodeName} ✓\n`);
      }
    }
  } catch (e: any) {
    broadcastLog(`[Patch] ⚠️ config-node.properties sync warning: ${e.message}\n`);
  }
}

function upsertIniSectionProperty(
  iniContent: string,
  section: string,
  propKey: string,
  propValue: string,
): { content: string; changed: boolean; sectionFound: boolean } {
  const sectionIndex = iniContent.indexOf(section);
  if (sectionIndex === -1) {
    return { content: iniContent, changed: false, sectionFound: false };
  }

  const nextSectionMatch = iniContent.slice(sectionIndex + section.length).match(/\n\[[^\]]+\]/);
  const sectionEnd = nextSectionMatch
    ? sectionIndex + section.length + nextSectionMatch.index!
    : iniContent.length;

  const sectionBody = iniContent.slice(sectionIndex, sectionEnd);
  // [ \t] only — \s would let an empty value match across the newline
  // and the replacement would swallow the next property line.
  const propRegex = new RegExp(`^${propKey}[ \\t]*=[ \\t]*.*$`, 'm');
  const targetLine = `${propKey} = ${propValue}`;

  if (propRegex.test(sectionBody)) {
    const currentLine = sectionBody.match(propRegex)?.[0] || '';
    if (currentLine === targetLine) {
      return { content: iniContent, changed: false, sectionFound: true };
    }
    const updatedSection = sectionBody.replace(propRegex, targetLine);
    const updatedContent = iniContent.slice(0, sectionIndex) + updatedSection + iniContent.slice(sectionEnd);
    return { content: updatedContent, changed: true, sectionFound: true };
  }

  const updatedSection = `${sectionBody.trimEnd()}\n${targetLine}\n`;
  const updatedContent = iniContent.slice(0, sectionIndex) + updatedSection + iniContent.slice(sectionEnd);
  return { content: updatedContent, changed: true, sectionFound: true };
}

function hardenGeneratedConfigs(targetDir: string, version: CatapultVersionDef): void {
  try {
    const nodesDir = path.join(targetDir, 'nodes');
    if (!fs.existsSync(nodesDir)) return;

    const presetNodes = loadPresetNodes();
    let touchedFiles = 0;

    for (const nodeName of fs.readdirSync(nodesDir)) {
      for (const configDir of ['server-config', 'broker-config']) {
        const resourcesDir = path.join(nodesDir, nodeName, configDir, 'resources');
        if (!fs.existsSync(resourcesDir)) continue;

        const configNodePath = path.join(resourcesDir, 'config-node.properties');
        if (fs.existsSync(configNodePath)) {
          let content = fs.readFileSync(configNodePath, 'utf-8');
          let changed = false;

          // friendlyName is required for catapult startup, but it is
          // user-facing: prefer the value from custom-preset.yml, keep an
          // existing non-empty value, and only fall back to the node dir
          // name as a last resort.  Never clobber a user value with the
          // generated dir name (official presets name the dir "node").
          const presetFriendly = String(resolvePresetNodeEntry(presetNodes, nodeName).friendlyName ?? '').trim();
          const currentFriendly = (readIniSectionProperty(content, '[localnode]', 'friendlyName') ?? '').trim();
          const desiredFriendly = presetFriendly || currentFriendly || nodeName || 'Local Node';
          if (currentFriendly !== desiredFriendly) {
            const friendlyNameResult = upsertIniSectionProperty(content, '[localnode]', 'friendlyName', desiredFriendly);
            if (friendlyNameResult.changed) {
              content = friendlyNameResult.content;
              changed = true;
              broadcastLog(`[Safety] ${nodeName}/${configDir}: enforced [localnode].friendlyName = ${desiredFriendly}\n`);
            }
          }

          if (changed) {
            fs.writeFileSync(configNodePath, content, 'utf-8');
            touchedFiles += 1;
          }
        }

        const configNetworkPath = path.join(resourcesDir, 'config-network.properties');
        if (fs.existsSync(configNetworkPath)) {
          let content = fs.readFileSync(configNetworkPath, 'utf-8');
          let changed = false;

          for (const patch of [...version.configPatches, ...(version.postGenPatches ?? [])]) {
            if (patch.file !== 'config-network.properties') continue;
            for (const [key, value] of Object.entries(patch.props)) {
              if (!String(value).trim()) continue;
              // These patch values are "key must exist" defaults for V3 —
              // never overwrite an existing non-empty value.  Official
              // presets carry real fork heights (e.g. testnet's
              // uniqueAggregateTransactionHash = 2'742'000); clobbering
              // them with the generic '0' stalls sync with
              // Failure_Aggregate_V2_Prohibited.
              const existing = (readIniSectionProperty(content, patch.section, key) ?? '').trim();
              if (existing) continue;
              const result = upsertIniSectionProperty(content, patch.section, key, String(value));
              if (result.changed) {
                content = result.content;
                changed = true;
                broadcastLog(`[Safety] ${nodeName}/${configDir}: enforced ${patch.section}.${key}=${value}\n`);
              }
            }
          }

          if (changed) {
            fs.writeFileSync(configNetworkPath, content, 'utf-8');
            touchedFiles += 1;
          }
        }
      }
    }

    if (touchedFiles > 0) {
      broadcastLog(`[Safety] Hardened generated config files: ${touchedFiles} file(s) updated\n`);
    } else {
      broadcastLog('[Safety] Generated config invariants already satisfied\n');
    }
  } catch (e: any) {
    broadcastLog(`[Safety] ⚠️ Hardening warning: ${e.message}\n`);
  }
}

function validateGeneratedConfigsOrThrow(targetDir: string, version: CatapultVersionDef): void {
  const errors: string[] = [];
  const nodesDir = path.join(targetDir, 'nodes');
  if (!fs.existsSync(nodesDir)) {
    throw new Error('[FailFast] nodes directory not found');
  }

  const readSectionBody = (content: string, section: string): string | null => {
    const sectionIndex = content.indexOf(section);
    if (sectionIndex === -1) return null;
    const nextSectionMatch = content.slice(sectionIndex + section.length).match(/\n\[[^\]]+\]/);
    const sectionEnd = nextSectionMatch
      ? sectionIndex + section.length + nextSectionMatch.index!
      : content.length;
    return content.slice(sectionIndex, sectionEnd);
  };

  const hasNonEmptyProperty = (content: string, section: string, key: string): boolean => {
    const sectionBody = readSectionBody(content, section);
    if (!sectionBody) return false;
    const keyMatch = sectionBody.match(new RegExp(`^${key}[ \\t]*=[ \\t]*(.*)$`, 'm'));
    if (!keyMatch) return false;
    const value = (keyMatch[1] || '').replace(/[;#].*$/, '').trim();
    return value.length > 0;
  };

  for (const nodeName of fs.readdirSync(nodesDir)) {
    for (const configDir of ['server-config', 'broker-config']) {
      const resourcesDir = path.join(nodesDir, nodeName, configDir, 'resources');
      if (!fs.existsSync(resourcesDir)) {
        errors.push(`${nodeName}/${configDir}: resources directory missing`);
        continue;
      }

      const nodeConfigPath = path.join(resourcesDir, 'config-node.properties');
      if (!fs.existsSync(nodeConfigPath)) {
        errors.push(`${nodeName}/${configDir}: config-node.properties missing`);
      } else {
        const nodeContent = fs.readFileSync(nodeConfigPath, 'utf-8');
        if (!hasNonEmptyProperty(nodeContent, '[localnode]', 'friendlyName')) {
          errors.push(`${nodeName}/${configDir}: missing required [localnode].friendlyName`);
        }
      }

      const networkConfigPath = path.join(resourcesDir, 'config-network.properties');
      if (!fs.existsSync(networkConfigPath)) {
        errors.push(`${nodeName}/${configDir}: config-network.properties missing`);
      } else {
        const networkContent = fs.readFileSync(networkConfigPath, 'utf-8');
        for (const patch of [...version.configPatches, ...(version.postGenPatches ?? [])]) {
          if (patch.file !== 'config-network.properties') continue;
          for (const [key, value] of Object.entries(patch.props)) {
            // Only enforce properties that must have concrete values.
            if (!String(value).trim()) continue;
            if (!hasNonEmptyProperty(networkContent, patch.section, key)) {
              errors.push(`${nodeName}/${configDir}: missing required ${patch.section}.${key}`);
            }
          }
        }
      }
    }
  }

  if (errors.length > 0) {
    const details = errors.slice(0, 12).join('; ');
    throw new Error(`[FailFast] Generated config validation failed (${errors.length} issue(s)): ${details}`);
  }

  broadcastLog('[FailFast] Generated config validation passed\n');
}

// Remove malformed INI lines from generated catapult config files.
// Some patch flows can leave orphan value-only lines (no '=') behind,
// which makes boost::property_tree ini_parser abort broker startup.
function sanitizeGeneratedIniFiles(targetDir: string): void {
  try {
    const nodesDir = path.join(targetDir, 'nodes');
    if (!fs.existsSync(nodesDir)) return;

    let fixedFiles = 0;
    let removedLines = 0;

    for (const nodeName of fs.readdirSync(nodesDir)) {
      for (const configDir of ['server-config', 'broker-config']) {
        const resourcesDir = path.join(nodesDir, nodeName, configDir, 'resources');
        if (!fs.existsSync(resourcesDir)) continue;

        const files = fs.readdirSync(resourcesDir).filter((f) => f.endsWith('.properties') || f.endsWith('.ini'));
        for (const file of files) {
          const filePath = path.join(resourcesDir, file);
          const content = fs.readFileSync(filePath, 'utf-8');
          const lines = content.split(/\r?\n/);

          const filtered: string[] = [];
          let localRemoved = 0;

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) {
              filtered.push(line);
              continue;
            }
            if (trimmed.startsWith('#') || trimmed.startsWith(';')) {
              filtered.push(line);
              continue;
            }
            if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
              filtered.push(line);
              continue;
            }
            if (!trimmed.includes('=')) {
              let merged = false;
              for (let i = filtered.length - 1; i >= 0; i--) {
                const prev = filtered[i];
                const prevTrimmed = prev.trim();
                if (!prevTrimmed) continue;
                if (prevTrimmed.startsWith('#') || prevTrimmed.startsWith(';')) continue;
                if (prevTrimmed.startsWith('[') && prevTrimmed.endsWith(']')) break;
                if (prevTrimmed.endsWith('=')) {
                  filtered[i] = `${prev.trimEnd()} ${trimmed}`;
                  localRemoved++;
                  merged = true;
                  break;
                }
                break;
              }

              if (merged) {
                continue;
              }
              localRemoved++;
              continue;
            }
            filtered.push(line);
          }

          if (localRemoved > 0) {
            fs.writeFileSync(filePath, `${filtered.join('\n')}\n`, 'utf-8');
            fixedFiles++;
            removedLines += localRemoved;
            broadcastLog(`[Patch] Sanitized malformed INI lines in ${nodeName}/${configDir}/${file} (-${localRemoved})\n`);
          }
        }
      }
    }

    if (fixedFiles > 0) {
      broadcastLog(`[Patch] ✅ INI sanitize complete (${fixedFiles} files, ${removedLines} lines removed)\n`);
    }
  } catch (e: any) {
    broadcastLog(`[Patch] ⚠️ INI sanitize warning: ${e.message}\n`);
  }
}

// =============================================================================
// Seed file import endpoints
// =============================================================================

/** Get seed import status */
app.get('/api/seed/status', (_req, res) => {
  const seedDir00 = path.join(SEED_DIR, '00000');
  const files: Record<string, number> = {};
  const required = ['00001.dat', '00001.stmt', 'hashes.dat'];
  const optional = ['00001.proof', 'proof.heights.dat'];

  let allRequired = true;
  for (const f of [...required, ...optional]) {
    const fp = path.join(seedDir00, f);
    if (fs.existsSync(fp)) {
      files[f] = fs.statSync(fp).size;
    } else if (required.includes(f)) {
      allRequired = false;
    }
  }

  // Check root-level index files too
  for (const f of ['index.dat', 'proof.index.dat']) {
    const fp = path.join(SEED_DIR, f);
    if (fs.existsSync(fp)) files[f] = fs.statSync(fp).size;
  }

  res.json({
    imported: allRequired && Object.keys(files).length >= required.length,
    ready: allRequired,
    files,
    requiredFiles: required,
    optionalFiles: optional,
  });
});

/** Upload seed files (JSON body with base64-encoded file contents) */
app.post('/api/seed/upload', (req, res) => {
  try {
    const { files } = req.body as { files: { name: string; data: string }[] };
    if (!files || !Array.isArray(files) || files.length === 0) {
      return res.status(400).json({ error: 'No files provided.' });
    }

    const seedDir00 = path.join(SEED_DIR, '00000');
    fs.mkdirSync(seedDir00, { recursive: true });

    const written: string[] = [];
    for (const f of files) {
      if (!f.name || !f.data) continue;

      // Security: only allow known seed file names
      const allowed = ['00001.dat', '00001.stmt', 'hashes.dat',
                       '00001.proof', 'proof.heights.dat',
                       'index.dat', 'proof.index.dat',
                       // Also accept data-format files (with 800-byte header)
                       '00000.dat', '00000.stmt', '00000.proof'];
      if (!allowed.includes(f.name)) {
        return res.status(400).json({ error: `Disallowed file name: ${f.name}` });
      }

      let buf = Buffer.from(f.data, 'base64');

      // If user provided data-format files (00000.*), strip the 800-byte offset header
      // and rename to seed-format (00001.*)
      const dataFormatMap: Record<string, string> = {
        '00000.dat': '00001.dat',
        '00000.stmt': '00001.stmt',
        '00000.proof': '00001.proof',
      };
      let destName = f.name;
      if (dataFormatMap[f.name]) {
        if (buf.length > 800) {
          buf = buf.subarray(800);   // strip offset header
          broadcastLog(`[Seed] Converted data-format ${f.name} → seed-format (stripped 800B header, payload=${buf.length}B)\n`);
        }
        destName = dataFormatMap[f.name];
      }

      // Root-level files go to SEED_DIR, sub-files to SEED_DIR/00000/
      const destDir = ['index.dat', 'proof.index.dat'].includes(destName) ? SEED_DIR : seedDir00;
      fs.writeFileSync(path.join(destDir, destName), buf);
      written.push(`${destName} (${buf.length}B)`);
    }

    res.json({ success: true, written });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** Clear imported seed files */
app.delete('/api/seed', (_req, res) => {
  try {
    if (fs.existsSync(SEED_DIR)) {
      fs.rmSync(SEED_DIR, { recursive: true, force: true });
    }
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// =============================================================================
// Network Share endpoints — export / import as ZIP
// =============================================================================

/**
 * Detect the host IP address for the sourceNodeHint.
 * Tries multiple strategies:
 *  1) Docker host gateway (inside container)
 *  2) hostname -I (Linux)
 *  3) Node.js os.networkInterfaces() fallback
 */
function detectHostIp(): string {
  try {
    const { execSync } = require('child_process');
    // Strategy 1: Docker host gateway
    try {
      const gw = execSync("ip route | awk '/default/ {print $3}'", { encoding: 'utf-8', timeout: 3000 }).trim();
      if (gw && gw !== '127.0.0.1') return gw;
    } catch { /* ignore */ }
    // Strategy 2: hostname -I
    try {
      const ips = execSync('hostname -I 2>/dev/null', { encoding: 'utf-8', timeout: 3000 }).trim().split(/\s+/);
      const ext = ips.find((ip: string) => ip && !ip.startsWith('127.') && !ip.startsWith('172.'));
      if (ext) return ext;
      if (ips[0]) return ips[0];
    } catch { /* ignore */ }
  } catch { /* ignore */ }

  // Strategy 3: Node.js network interfaces
  const os = require('os');
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const iface of nets[name] ?? []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return 'YOUR_HOST_IP';
}

/** GET /api/share/status — check whether a shareable network exists */
app.get('/api/share/status', (_req, res) => {
  try {
    const hasPreset = fs.existsSync(PRESET_PATH);
    const hasMeta = fs.existsSync(UI_META_PATH);

    // Seed can come from imported (shared/seed/) or generated (target/nemesis/seed/)
    const importedSeed = path.join(SEED_DIR, '00000', '00001.dat');
    const generatedSeed = path.join(TARGET_DIR, 'nemesis', 'seed', '00000', '00001.dat');
    const hasSeed = fs.existsSync(importedSeed) || fs.existsSync(generatedSeed);
    const seedSource: 'imported' | 'generated' | 'none' =
      fs.existsSync(importedSeed) ? 'imported' :
      fs.existsSync(generatedSeed) ? 'generated' : 'none';

    // Read network name & generation hash for display
    let networkName = '';
    let generationHashSeed = '';
    if (hasMeta) {
      try {
        const meta = parseJsonFile(UI_META_PATH);
        networkName = meta.networkName || meta.friendlyName || '';
      } catch { /* ignore */ }
    }
    if (hasPreset) {
      try {
        const doc = yaml.load(fs.readFileSync(PRESET_PATH, 'utf-8')) as Record<string, unknown>;
        const np = doc?.networkProperties as Record<string, unknown> | undefined;
        generationHashSeed = String(np?.nemesisGenerationHashSeed || '');
      } catch { /* ignore */ }
    }

    const detectedIp = detectHostIp();

    res.json({
      canExport: hasPreset && hasSeed,
      hasPreset,
      hasMeta,
      hasSeed,
      seedSource,
      networkName,
      generationHashSeed,
      detectedIp,
      nodeRestPort: NODE_REST_PORT,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** GET /api/share/export — download a .symbol-network.zip package */
app.get('/api/share/export', (req, res) => {
  try {
    if (!fs.existsSync(PRESET_PATH)) {
      return res.status(400).json({ error: 'No preset file found. Configure and start the network first.' });
    }

    const sourceNodeHint = String(req.query.sourceNodeHint || '') || undefined;

    // Determine seed source directory
    const importedSeedDir = path.join(SEED_DIR, '00000');
    const generatedSeedDir = path.join(TARGET_DIR, 'nemesis', 'seed', '00000');
    const seedSrcDir = fs.existsSync(path.join(importedSeedDir, '00001.dat'))
      ? importedSeedDir
      : fs.existsSync(path.join(generatedSeedDir, '00001.dat'))
        ? generatedSeedDir
        : null;

    if (!seedSrcDir) {
      return res.status(400).json({ error: 'No nemesis seed data found. Start the network at least once first.' });
    }

    // Read metadata
    let uiMeta: Record<string, unknown> = {};
    if (fs.existsSync(UI_META_PATH)) {
      try { uiMeta = parseJsonFile(UI_META_PATH); } catch { /* */ }
    }
    // Override sourceNodeUrl in the export if user provided a hint
    if (sourceNodeHint) {
      uiMeta.sourceNodeUrl = sourceNodeHint;
    }

    // Build metadata.json
    const presetDoc = yaml.load(fs.readFileSync(PRESET_PATH, 'utf-8')) as Record<string, unknown>;
    const np = presetDoc?.networkProperties as Record<string, unknown> | undefined;
    const metadata = {
      formatVersion: 1,
      exportedAt: new Date().toISOString(),
      networkName: uiMeta.networkName || uiMeta.friendlyName || '',
      generationHashSeed: np?.nemesisGenerationHashSeed || '',
      catapultVersion: uiMeta.catapultVersion || 'v3',
      sourceNodeHint: sourceNodeHint || uiMeta.sourceNodeUrl || '',
    };

    // Determine safe filename
    const safeName = String(metadata.networkName || 'symbol-network').replace(/[^a-zA-Z0-9_-]/g, '_');

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}.symbol-network.zip"`);
    res.setHeader('Transfer-Encoding', 'chunked');

    const archive = archiver('zip', { zlib: { level: 6 } });
    archive.on('error', (err: Error) => {
      broadcastLog(`[Share] ❌ Export error: ${err.message}\n`);
      if (!res.headersSent) res.status(500).end();
    });
    archive.pipe(res);

    // 1) metadata.json
    archive.append(JSON.stringify(metadata, null, 2), { name: 'metadata.json' });

    // 2) custom-preset.yml — sanitize patched image names back to originals
    //    so the package works on other machines that don't have local patched images.
    let presetContent = fs.readFileSync(PRESET_PATH, 'utf-8');
    presetContent = presetContent.replace(
      /symbol-server-patched:(\S+)/g,
      'symbolplatform/symbol-server:$1',
    );
    // Same for custom-version patched names (e.g. catapult-server-bnl-patched:local
    // → catapult-server-bnl:local): the receiving machine can have the original
    // custom image loaded, but never our locally-built "-patched" derivative.
    for (const ver of CATAPULT_VERSIONS) {
      if (ver.id !== 'custom' && !ver.id.startsWith('custom-')) continue;
      const base = ver.serverImage;
      const tag = base.split(':')[1] ?? 'latest';
      const patched = `${base.split(':')[0].replace(/\//g, '-')}-patched:${tag}`;
      presetContent = presetContent.split(patched).join(base);
    }

    // Backfill auto-generated values from TARGET_DIR/preset.yml
    // (symbol-bootstrap generates nemesisGenerationHashSeed, nemesisSignerPublicKey,
    //  currencyMosaicId, harvestingMosaicId, etc. which may not be in custom-preset.yml)
    const generatedPresetPath = path.join(TARGET_DIR, 'preset.yml');
    if (fs.existsSync(generatedPresetPath)) {
      try {
        const genDoc = yaml.load(fs.readFileSync(generatedPresetPath, 'utf-8')) as Record<string, unknown>;
        const custDoc = yaml.load(presetContent) as Record<string, unknown>;
        if (custDoc && genDoc) {
          // Ensure networkProperties exists
          if (!custDoc.networkProperties) custDoc.networkProperties = {};
          const np = custDoc.networkProperties as Record<string, unknown>;

          // Backfill top-level networkProperties keys
          const npBackfillKeys = ['nemesisGenerationHashSeed', 'nemesisSignerPublicKey', 'epochAdjustment'];
          for (const k of npBackfillKeys) {
            if (!np[k] && genDoc[k]) {
              np[k] = genDoc[k];
              broadcastLog(`[Share] Backfilled ${k} from generated preset\n`);
            }
          }

          // Backfill chain keys
          if (!np.chain) np.chain = {};
          const chain = np.chain as Record<string, unknown>;
          const chainBackfillKeys = ['currencyMosaicId', 'harvestingMosaicId'];
          for (const k of chainBackfillKeys) {
            if (!chain[k] && genDoc[k]) {
              chain[k] = genDoc[k];
              broadcastLog(`[Share] Backfilled chain.${k} from generated preset\n`);
            }
          }

          presetContent = yaml.dump(custDoc, { lineWidth: 120, noRefs: true, quotingType: "'", forceQuotes: false });
        }
      } catch (e: any) {
        broadcastLog(`[Share] ⚠️  Could not backfill generated values: ${e.message}\n`);
      }
    }

    // Sanitize nodes[] for joining nodes:
    // - Replace peerNodeUrls with the EXPORTER'S own URL (sourceNodeHint) so that
    //   importing machines discover THIS node as a peer (not themselves).
    // - Strip machine-specific fields that each node sets independently.
    try {
      const exportDoc = yaml.load(presetContent) as Record<string, unknown>;
      if (exportDoc && Array.isArray(exportDoc.nodes)) {
        exportDoc.nodes = (exportDoc.nodes as Record<string, unknown>[]).map((node) => {
          const cleaned = { ...node };
          // Point peerNodeUrls at the exporting (origin) node so importing nodes
          // can find us. If no hint is available, remove the field entirely so
          // symbol-bootstrap uses knownPeers from peers-p2p.json instead.
          const originUrl = sourceNodeHint || (uiMeta.sourceNodeUrl as string) || '';
          if (originUrl) {
            cleaned.peerNodeUrls = originUrl;
          } else {
            delete cleaned.peerNodeUrls;
          }
          // Clear fields that belong to this specific machine.
          // The importing node sets these for itself during Start.
          delete cleaned.host;          // each machine has its own host/IP
          delete cleaned.friendlyName;  // each node has its own display name
          delete cleaned.localNetworks; // auto-patched by patchLocalNetworks()
          delete cleaned.trustedHosts;  // auto-patched by patchLocalNetworks()
          return cleaned;
        });
        presetContent = yaml.dump(exportDoc, { lineWidth: 120, noRefs: true, quotingType: "'", forceQuotes: false });
        broadcastLog(`[Share] 🧹 Sanitized nodes[] in export (peerNodeUrls → ${sourceNodeHint || 'cleared'})\n`);
      }
    } catch (e: any) {
      broadcastLog(`[Share] ⚠️  Could not sanitize nodes section: ${e.message}\n`);
    }

    archive.append(presetContent, { name: 'custom-preset.yml' });

    // 3) ui-meta.json
    archive.append(JSON.stringify(uiMeta, null, 2), { name: 'ui-meta.json' });

    // 4) seed files
    const seedFiles = ['00001.dat', '00001.stmt', 'hashes.dat', '00001.proof', 'proof.heights.dat'];
    for (const f of seedFiles) {
      const fp = path.join(seedSrcDir, f);
      if (fs.existsSync(fp)) {
        archive.file(fp, { name: `seed/00000/${f}` });
      }
    }
    // Root-level seed index files
    const seedParent = path.dirname(seedSrcDir);
    for (const f of ['index.dat', 'proof.index.dat']) {
      const fp = path.join(seedParent, f);
      if (fs.existsSync(fp)) {
        archive.file(fp, { name: `seed/${f}` });
      }
    }

    archive.finalize();
    broadcastLog(`[Share] ✅ Exporting network package: ${safeName}.symbol-network.zip\n`);
  } catch (err: any) {
    broadcastLog(`[Share] ❌ Export failed: ${err.message}\n`);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

/** POST /api/share/import — upload a .symbol-network.zip and unpack it */
app.post('/api/share/import', (req, res) => {
  try {
    // Import should only be done while stopped, otherwise stale runtime data can
    // remain active and cause network mismatches after join.
    if (networkStatus.state !== 'stopped') {
      return res.status(409).json({
        error: 'Node must be stopped before importing a network package. Please stop the node first.',
      });
    }

    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      try {
        const zipBuf = Buffer.concat(chunks);
        if (zipBuf.length < 4) {
          return res.status(400).json({ error: 'Empty or invalid ZIP file.' });
        }

        const zip = new AdmZip(zipBuf);
        const entries = zip.getEntries();

        // Validate required files exist in ZIP
        const entryNames = entries.map((e: any) => e.entryName);
        if (!entryNames.includes('custom-preset.yml')) {
          return res.status(400).json({ error: 'Invalid package: custom-preset.yml not found.' });
        }
        if (!entryNames.some((n: string) => n === 'seed/00000/00001.dat')) {
          return res.status(400).json({ error: 'Invalid package: seed/00000/00001.dat not found.' });
        }

        // Read metadata
        let metadata: Record<string, unknown> = {};
        const metaEntry = zip.getEntry('metadata.json');
        if (metaEntry) {
          try { metadata = JSON.parse(metaEntry.getData().toString('utf-8')); } catch { /* */ }
        }

        // 1) Extract custom-preset.yml
        const presetEntry = zip.getEntry('custom-preset.yml');
        if (presetEntry) {
          fs.writeFileSync(PRESET_PATH, presetEntry.getData());
          broadcastLog(`[Share] 📄 Imported custom-preset.yml (${presetEntry.getData().length}B)\n`);
        }

        // 2) Extract ui-meta.json
        const uiMetaEntry = zip.getEntry('ui-meta.json');
        if (uiMetaEntry) {
          fs.writeFileSync(UI_META_PATH, uiMetaEntry.getData());
          broadcastLog(`[Share] 📄 Imported ui-meta.json (${uiMetaEntry.getData().length}B)\n`);
        }

        // 3) Extract seed files
        const seedDir00 = path.join(SEED_DIR, '00000');
        fs.mkdirSync(seedDir00, { recursive: true });
        const seedEntries = entries.filter((e: any) => e.entryName.startsWith('seed/') && !e.isDirectory);
        for (const entry of seedEntries) {
          const relativePath = entry.entryName.replace(/^seed\//, '');
          // Root-level files (index.dat, proof.index.dat) go to SEED_DIR
          // Sub-files (00000/*) go to SEED_DIR/00000/
          const destPath = relativePath.includes('/')
            ? path.join(SEED_DIR, relativePath)
            : path.join(SEED_DIR, relativePath);
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
          fs.writeFileSync(destPath, entry.getData());
          broadcastLog(`[Share] 🌱 Imported seed: ${relativePath} (${entry.getData().length}B)\n`);
        }

        // 4) Clean runtime/generated data so next start performs a true join
        // with imported preset + seed (prevents carrying over old chain/addresses).
        const dirsToClean = ['databases', 'nodes', 'docker', 'gateways'];
        for (const dir of dirsToClean) {
          const dirPath = path.join(TARGET_DIR, dir);
          if (fs.existsSync(dirPath)) {
            fs.rmSync(dirPath, { recursive: true, force: true });
            broadcastLog(`[Share] 🧹 Removed stale ${dir}/\n`);
          }
        }
        for (const file of ['preset.yml', 'addresses.yml']) {
          const filePath = path.join(TARGET_DIR, file);
          if (fs.existsSync(filePath)) {
            fs.rmSync(filePath, { force: true });
            broadcastLog(`[Share] 🧹 Removed stale ${file}\n`);
          }
        }
        const targetNemesisDir = path.join(TARGET_DIR, 'nemesis');
        if (fs.existsSync(targetNemesisDir)) {
          fs.rmSync(targetNemesisDir, { recursive: true, force: true });
          broadcastLog('[Share] 🧹 Removed stale nemesis/\n');
        }

        // 4b) Patch peerNodeUrls in imported custom-preset.yml so the joining
        //     node peers with the ORIGIN (not itself).
        //     sourceNodeHint in metadata.json is the exporter's REST URL.
        const importOriginUrl: string = (metadata.sourceNodeHint as string) || '';
        if (importOriginUrl) {
          try {
            const importedPreset = yaml.load(fs.readFileSync(PRESET_PATH, 'utf-8')) as Record<string, unknown>;
            if (importedPreset && Array.isArray(importedPreset.nodes)) {
              (importedPreset.nodes as Record<string, unknown>[]).forEach((node) => {
                (node as Record<string, unknown>).peerNodeUrls = importOriginUrl;
              });
              fs.writeFileSync(PRESET_PATH, yaml.dump(importedPreset, { lineWidth: 120, noRefs: true, quotingType: "'", forceQuotes: false }), 'utf-8');
              broadcastLog(`[Share] 🔗 Set nodes[].peerNodeUrls → ${importOriginUrl}\n`);
            }
          } catch (e: any) {
            broadcastLog(`[Share] ⚠️  Could not patch peerNodeUrls in preset: ${e.message}\n`);
          }
          // Also update sourceNodeUrl in ui-meta.json so Step 4c's peer fetch
          // also uses the correct origin URL.
          try {
            if (fs.existsSync(UI_META_PATH)) {
              const uiMetaImport = parseJsonFile(UI_META_PATH);
              uiMetaImport.sourceNodeUrl = importOriginUrl;
              fs.writeFileSync(UI_META_PATH, JSON.stringify(uiMetaImport, null, 2), 'utf-8');
              broadcastLog(`[Share] 🔗 Updated ui-meta.json sourceNodeUrl → ${importOriginUrl}\n`);
            }
          } catch { /* ignore */ }
        } else {
          broadcastLog('[Share] ℹ️  No sourceNodeHint in package — peerNodeUrls not patched (set manually in Config)\n');
        }

        // 5) Build response with imported config for UI
        let importedConfig: Record<string, unknown> = {};
        try {
          const presetData = yaml.load(fs.readFileSync(PRESET_PATH, 'utf-8')) as Record<string, unknown>;
          // Flatten if nested
          if (presetData && presetData.networkProperties) {
            importedConfig = bootstrapPresetToFlat(presetData);
          } else {
            importedConfig = presetData ?? {};
          }
          // Merge UI metadata
          if (fs.existsSync(UI_META_PATH)) {
            const meta = parseJsonFile(UI_META_PATH);
            importedConfig = mergeCustomConfigMetadata(importedConfig, meta);
          }
        } catch { /* ignore parse errors */ }

        broadcastLog(`[Share] ✅ Network package imported successfully\n`);
        res.json({
          success: true,
          metadata,
          config: importedConfig,
          seedFiles: seedEntries.map((e: any) => e.entryName),
        });
      } catch (err: any) {
        broadcastLog(`[Share] ❌ Import failed: ${err.message}\n`);
        res.status(400).json({ error: `Failed to process ZIP: ${err.message}` });
      }
    });
    req.on('error', (err) => {
      res.status(500).json({ error: err.message });
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// =============================================================================
// Backup / Restore endpoints
// =============================================================================

/** GET /api/backup — download a ZIP containing node identity files */
app.get('/api/backup', (_req, res) => {
  res.status(410).json({ error: 'Create a saved backup with POST /api/backups, then download it.' });
});

app.get('/api/backups', (_req, res) => {
  res.json({ backups: backupFiles.list(), nodeState: networkStatus.state });
});

app.get('/api/backups/:id/download', (req, res) => {
  const job = backupFiles.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Backup not found' });
  if (job.state !== 'ready') return res.status(409).json({ error: 'Backup is not ready' });
  res.setHeader('Cache-Control', 'private, no-store');
  res.download(backupFiles.filePath(job.id), job.filename, (err: any) => {
    if (err && !res.headersSent) res.status(err.statusCode || err.status || 500).end();
    else if (err) res.destroy();
  });
});

app.delete('/api/backups/:id', (req, res) => {
  const job = backupFiles.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Backup not found' });
  if (job.state === 'creating') return res.status(409).json({ error: 'Backup is being created' });
  try { backupFiles.remove(job.id); res.json({ success: true }); }
  catch (err: any) { res.status(500).json({ error: err.message }); }
});

app.post('/api/backups', async (req, res) => {
  try {
    // ?full=1 → include block data + MongoDB.  Essential for custom networks
    // where this node's block store IS the chain (no peers to resync from).
    const distribution = req.body?.kind === 'fast-sync';
    if (req.body?.kind !== undefined && !['backup', 'fast-sync'].includes(req.body.kind)) {
      return res.status(400).json({ error: 'Unknown backup kind.' });
    }
    const full = distribution || req.body?.full === true;
    if (backupFiles.busy || pendingMutations > 0 || activeProcess || isStartSequenceInFlight) {
      return res.status(409).json({ error: 'Another operation is in progress.' });
    }
    if (full && networkStatus.state !== 'stopped' && networkStatus.state !== 'error') {
      return res.status(409).json({
        error: 'NODE_RUNNING',
        message: 'Full backup (block data) requires the node to be stopped for consistency.',
      });
    }

    if (full) {
      // Fail closed if Docker is unavailable; cached UI state alone is insufficient.
      const names = execSync('docker ps --format "{{.Names}}"', { encoding: 'utf8', timeout: 10000 }).trim().split(/\r?\n/);
      if (names.some(name => NODE_CONTAINER_NAMES.includes(name) || /api-node|peer-node|rest-gateway/.test(name))) {
        return res.status(409).json({ error: 'Stop all node containers before creating a full backup.' });
      }
    }

    backupPreparing = true;
    let snapshot: Snapshot | undefined;
    let fastSyncUnavailable: string | undefined;
    if (full) {
      try { snapshot = await createSnapshot(TARGET_DIR); }
      catch (e: any) {
        if (distribution) return res.status(409).json({ error: `Fast Sync export unavailable: ${e.message}` });
        fastSyncUnavailable = e.message;
        broadcastLog(`[Backup] Fast Sync unavailable for this backup: ${e.message}\n`);
      }
    }
    if (distribution) {
      if (!snapshot) throw new Error('Fast Sync metadata is required.');
      const node = snapshot.node;
      const job = backupFiles.start(true, [], [
        { diskPath: path.join(TARGET_DIR, 'nodes', node, 'data'), zipPath: `blockdata/${node}` },
        { diskPath: path.join(TARGET_DIR, 'databases', 'db'), zipPath: 'databases/db' },
      ], { formatVersion: 1, type: 'node-fast-sync', full: false, createdAt: new Date().toISOString(), fastSync: snapshot },
      name => selectedPath(name, node) !== null);
      return res.status(202).json(job);
    }
    broadcastLog(`[Backup] Creating ${full ? 'FULL' : 'identity'} node backup ZIP...\n`);

    // Collect files to backup
    const filesToBackup: { diskPath: string; zipPath: string }[] = [];

    // 1) custom-preset.yml
    if (fs.existsSync(PRESET_PATH)) {
      filesToBackup.push({ diskPath: PRESET_PATH, zipPath: 'custom-preset.yml' });
    } else {
      return res.status(400).json({ error: 'custom-preset.yml not found. Start your node at least once first.' });
    }

    // 2) .ui-meta.json (UI metadata — preset/assembly/version)
    if (fs.existsSync(UI_META_PATH)) {
      filesToBackup.push({ diskPath: UI_META_PATH, zipPath: 'ui-meta.json' });
    }

    // 3) addresses.yml
    const addressesPath = path.join(TARGET_DIR, 'addresses.yml');
    if (fs.existsSync(addressesPath)) {
      filesToBackup.push({ diskPath: addressesPath, zipPath: 'addresses.yml' });
    } else {
      broadcastLog('[Backup] ⚠️  addresses.yml not found — skipping (not yet generated?)\n');
    }

    // 3b) Generated preset.yml — REQUIRED for key reuse on restore.
    //     `symbol-bootstrap config --upgrade` only reuses the keys in
    //     addresses.yml when target/preset.yml also exists; without it a
    //     NEW identity is generated and (on a restored custom chain) the
    //     new harvester has no importance → no blocks are ever produced.
    const generatedPresetPath = path.join(TARGET_DIR, 'preset.yml');
    if (fs.existsSync(generatedPresetPath)) {
      filesToBackup.push({ diskPath: generatedPresetPath, zipPath: 'preset.yml' });
    }

    // 4) nemesis/seed directory
    const nemesisSeedDir = path.join(TARGET_DIR, 'nemesis', 'seed', '00000');
    if (fs.existsSync(nemesisSeedDir)) {
      const seedFiles = fs.readdirSync(nemesisSeedDir);
      for (const f of seedFiles) {
        const fp = path.join(nemesisSeedDir, f);
        if (fs.statSync(fp).isFile()) {
          filesToBackup.push({ diskPath: fp, zipPath: `nemesis/seed/00000/${f}` });
        }
      }
    }

    // Also check for seed index files at parent level
    const nemesisSeedParent = path.join(TARGET_DIR, 'nemesis', 'seed');
    for (const f of ['index.dat', 'proof.index.dat']) {
      const fp = path.join(nemesisSeedParent, f);
      if (fs.existsSync(fp)) {
        filesToBackup.push({ diskPath: fp, zipPath: `nemesis/seed/${f}` });
      }
    }

    // 5) nemesis/transactions directory
    const nemesisTxDir = path.join(TARGET_DIR, 'nemesis', 'transactions');
    if (fs.existsSync(nemesisTxDir)) {
      const txFiles = fs.readdirSync(nemesisTxDir);
      for (const f of txFiles) {
        const fp = path.join(nemesisTxDir, f);
        if (fs.statSync(fp).isFile()) {
          filesToBackup.push({ diskPath: fp, zipPath: `nemesis/transactions/${f}` });
        }
      }
    }

    // 6) Delegated harvesters (nodes/<node>/data/harvesters.dat).
    //    Carries the delegators over to the restored node.  The entries are
    //    encrypted with the node's transport key, so they stay decryptable
    //    because addresses.yml (same keys) is part of the same backup.
    const nodesDirBackup = path.join(TARGET_DIR, 'nodes');
    if (fs.existsSync(nodesDirBackup)) {
      for (const nodeName of fs.readdirSync(nodesDirBackup)) {
        const harvestersPath = path.join(nodesDirBackup, nodeName, 'data', 'harvesters.dat');
        if (fs.existsSync(harvestersPath)) {
          filesToBackup.push({ diskPath: harvestersPath, zipPath: `harvesters/${nodeName}/harvesters.dat` });
        }
      }
    }

    // 7) Full backup: block data (nodes/*/data) + MongoDB (databases/).
    //    Restored via .pending-restore staging on the next start.
    const dirsToBackup: { diskPath: string; zipPath: string }[] = [];
    if (full) {
      const nodesDirFull = path.join(TARGET_DIR, 'nodes');
      if (fs.existsSync(nodesDirFull)) {
        for (const nodeName of fs.readdirSync(nodesDirFull)) {
          const dataDir = path.join(nodesDirFull, nodeName, 'data');
          if (fs.existsSync(dataDir)) {
            dirsToBackup.push({ diskPath: dataDir, zipPath: `blockdata/${nodeName}` });
          }
        }
      }
      const databasesDir = path.join(TARGET_DIR, 'databases');
      if (fs.existsSync(databasesDir)) {
        dirsToBackup.push({ diskPath: databasesDir, zipPath: 'databases' });
      }
    }

    // Build backup metadata
    const backupMeta = {
      formatVersion: 1,
      type: full ? 'node-full-backup' : 'node-backup',
      full,
      fastSync: snapshot,
      fastSyncUnavailable,
      createdAt: new Date().toISOString(),
      files: [...filesToBackup.map((f) => f.zipPath), ...dirsToBackup.map((d) => `${d.zipPath}/`)],
    };

    const job = backupFiles.start(full, filesToBackup, dirsToBackup, backupMeta);
    res.status(202).json(job);
  } catch (err: any) {
    broadcastLog(`[Backup] ❌ Failed: ${err.message}\n`);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  } finally { backupPreparing = false; }
});

/** GET /api/backup/status — check which backup files are available */
app.get('/api/backup/status', async (_req, res) => {
  const addressesPath = path.join(TARGET_DIR, 'addresses.yml');
  const nemesisSeedDir = path.join(TARGET_DIR, 'nemesis', 'seed', '00000');
  const nemesisTxDir = path.join(TARGET_DIR, 'nemesis', 'transactions');

  const hasPreset = fs.existsSync(PRESET_PATH);
  const hasAddresses = fs.existsSync(addressesPath);
  const hasSeed = fs.existsSync(nemesisSeedDir) && fs.readdirSync(nemesisSeedDir).length > 0;
  const hasTx = fs.existsSync(nemesisTxDir) && fs.readdirSync(nemesisTxDir).length > 0;
  const nodesDirStatus = path.join(TARGET_DIR, 'nodes');
  const hasHarvesters = fs.existsSync(nodesDirStatus) && fs.readdirSync(nodesDirStatus)
    .some((d) => fs.existsSync(path.join(nodesDirStatus, d, 'data', 'harvesters.dat')));

  // Approximate size of a full backup (block data + MongoDB), for the UI hint
  let blockDataBytes = 0;
  try {
    const { execSync } = await import('child_process');
    const out = execSync(
      `du -sb ${TARGET_DIR}/nodes/*/data ${TARGET_DIR}/databases 2>/dev/null || true`,
      { timeout: 60_000, stdio: 'pipe' },
    ).toString();
    for (const line of out.split('\n')) {
      const m = line.match(/^(\d+)\s/);
      if (m) blockDataBytes += Number(m[1]);
    }
  } catch { /* size unknown */ }

  res.json({
    canBackup: hasPreset,
    files: {
      'custom-preset.yml': hasPreset,
      'addresses.yml': hasAddresses,
      'nemesis/seed/': hasSeed,
      'nemesis/transactions/': hasTx,
      'harvesters.dat': hasHarvesters,
    },
    fullBackup: {
      available: blockDataBytes > 0,
      bytes: blockDataBytes,
    },
    nodeState: networkStatus.state,
  });
});

/** POST /api/restore — upload a backup ZIP and restore node identity */
app.post('/api/restore', (req, res) => {
  // Only allow restore when node is stopped
  if (networkStatus.state !== 'stopped') {
    return res.status(409).json({
      error: 'Node must be stopped before restoring. Please stop the node first.',
    });
  }

  // Stream the upload to disk — full backups carry gigabytes of block data
  // and must never be buffered in memory.  Staging lives inside TARGET_DIR
  // so later renames into place are instant (same filesystem).
  fs.mkdirSync(TARGET_DIR, { recursive: true });
  const uploadPath = path.join(TARGET_DIR, '.restore-upload.zip');
  const extractDir = path.join(TARGET_DIR, '.restore-extract');
  const cleanupStaging = () => {
    try { fs.rmSync(uploadPath, { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  const uploadStream = fs.createWriteStream(uploadPath);
  req.pipe(uploadStream);
  uploadStream.on('error', (err: Error) => {
    cleanupStaging();
    if (!res.headersSent) res.status(500).json({ error: `Upload failed: ${err.message}` });
  });
  uploadStream.on('finish', async () => {
    try {
      const zipSize = fs.existsSync(uploadPath) ? fs.statSync(uploadPath).size : 0;
      if (zipSize < 4) {
        cleanupStaging();
        return res.status(400).json({ error: 'Empty or invalid ZIP file.' });
      }
      broadcastLog(`[Restore] Received backup ZIP (${(zipSize / (1024 * 1024)).toFixed(1)} MB)\n`);

      // Extract on disk.  CLI unzip streams; AdmZip (in-memory) is only a
      // fallback for small archives when the CLI is unavailable.
      fs.rmSync(extractDir, { recursive: true, force: true });
      fs.mkdirSync(extractDir, { recursive: true });
      const { execSync: execSyncRestore } = await import('child_process');
      try {
        execSyncRestore(`unzip -o -q "${uploadPath}" -d "${extractDir}"`, {
          timeout: 1_800_000,
          stdio: 'pipe',
        });
      } catch (unzipErr: any) {
        if (zipSize <= 200 * 1024 * 1024) {
          broadcastLog('[Restore] unzip CLI unavailable/failed — falling back to AdmZip\n');
          new AdmZip(uploadPath).extractAllTo(extractDir, true);
        } else {
          throw new Error(`unzip failed on large archive: ${unzipErr.message}`);
        }
      }
      fs.rmSync(uploadPath, { force: true });

      // Collect extracted files (paths relative to extractDir, / separators)
      const extractedFiles: string[] = [];
      const walkExtract = (dir: string, prefix: string) => {
        for (const item of fs.readdirSync(dir)) {
          const p = path.join(dir, item);
          const rel = prefix ? `${prefix}/${item}` : item;
          if (fs.statSync(p).isDirectory()) walkExtract(p, rel);
          else extractedFiles.push(rel);
        }
      };
      walkExtract(extractDir, '');

      // Compat shims so the per-file restore logic below reads from disk.
      // getData() is only ever called for small identity files — block data
      // is moved wholesale via rename, never loaded into memory.
      const entries = extractedFiles.map((rel) => ({
        entryName: rel,
        isDirectory: false,
        getData: () => fs.readFileSync(path.join(extractDir, rel)),
      }));
      const zip = { getEntry: (name: string) => entries.find((e) => e.entryName === name) ?? null };

      broadcastLog(`[Restore] Extracted ${entries.length} entries\n`);

      // Validate: must contain custom-preset.yml
      if (!extractedFiles.includes('custom-preset.yml')) {
        cleanupStaging();
        return res.status(400).json({ error: 'Not a restorable backup: custom-preset.yml not found. Use Fast Sync for a Fast Sync package.' });
      }

      const restoreMeta = zip.getEntry('backup-meta.json');
      if (restoreMeta && JSON.parse(restoreMeta.getData().toString('utf8')).type === 'node-fast-sync') {
        cleanupStaging();
        return res.status(400).json({ error: 'Fast Sync packages cannot be used for identity restore. Use Fast Sync instead.' });
      }

      // ── Step 0: Clean existing runtime data ──────────────────────────
      // We must remove blockchain data, databases, generated configs, and
      // docker-compose files so that `symbol-bootstrap start` performs a
      // fresh config/compose/run cycle instead of --upgrade (which would
      // keep incompatible blocks from a different network).
      broadcastLog('[Restore] 🧹 Cleaning existing runtime data in target directory...\n');

      const { execSync } = await import('child_process');

      // Stop any lingering Docker containers that may hold file locks
      const composePath = path.join(TARGET_DIR, 'docker', 'docker-compose.yml');
      if (fs.existsSync(composePath)) {
        try {
          execSync(`docker compose -f "${composePath}" down --remove-orphans 2>/dev/null || true`, {
            timeout: 60_000,
            stdio: 'pipe',
          });
          broadcastLog('[Restore] Stopped leftover containers\n');
        } catch { /* ignore */ }
      }

      // Directories to remove (runtime/generated data)
      const dirsToClean = ['databases', 'nodes', 'docker', 'gateways'];
      for (const dir of dirsToClean) {
        const dirPath = path.join(TARGET_DIR, dir);
        if (fs.existsSync(dirPath)) {
          fs.rmSync(dirPath, { recursive: true, force: true });
          broadcastLog(`[Restore] 🗑️  Removed ${dir}/\n`);
        }
      }

      // Remove generated preset.yml (will be regenerated by config step)
      const generatedPreset = path.join(TARGET_DIR, 'preset.yml');
      if (fs.existsSync(generatedPreset)) {
        fs.unlinkSync(generatedPreset);
        broadcastLog('[Restore] 🗑️  Removed preset.yml (generated)\n');
      }

      // Remove existing nemesis directory (will be replaced by backup)
      const nemesisDir = path.join(TARGET_DIR, 'nemesis');
      if (fs.existsSync(nemesisDir)) {
        fs.rmSync(nemesisDir, { recursive: true, force: true });
        broadcastLog('[Restore] 🗑️  Removed nemesis/\n');
      }

      // Remove existing addresses.yml (will be replaced by backup)
      const existingAddresses = path.join(TARGET_DIR, 'addresses.yml');
      if (fs.existsSync(existingAddresses)) {
        fs.unlinkSync(existingAddresses);
      }

      broadcastLog('[Restore] ✅ Runtime data cleaned\n');

      // ── Step 1: Restore files from backup ────────────────────────────
      const restoredFiles: string[] = [];

      // Ensure TARGET_DIR exists
      fs.mkdirSync(TARGET_DIR, { recursive: true });

      // 1) Restore custom-preset.yml
      const presetEntry = zip.getEntry('custom-preset.yml');
      if (presetEntry) {
        fs.writeFileSync(PRESET_PATH, presetEntry.getData());
        restoredFiles.push('custom-preset.yml');
        broadcastLog(`[Restore] 📄 custom-preset.yml (${presetEntry.getData().length}B)\n`);
      }

      // 2) Restore ui-meta.json
      const uiMetaEntry = zip.getEntry('ui-meta.json');
      if (uiMetaEntry) {
        fs.writeFileSync(UI_META_PATH, uiMetaEntry.getData());
        restoredFiles.push('ui-meta.json');
        broadcastLog(`[Restore] 📄 ui-meta.json (${uiMetaEntry.getData().length}B)\n`);
      }

      // 3) Restore addresses.yml
      const addressesEntry = zip.getEntry('addresses.yml');
      if (addressesEntry) {
        const destPath = path.join(TARGET_DIR, 'addresses.yml');
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, addressesEntry.getData());
        restoredFiles.push('addresses.yml');
        broadcastLog(`[Restore] 🔑 addresses.yml (${addressesEntry.getData().length}B)\n`);
      }

      // 3b) Restore the generated preset.yml.  Together with addresses.yml
      //     this switches the next `symbol-bootstrap config --upgrade` into
      //     the upgrade path, which REUSES the backed-up node keys instead
      //     of generating a new identity.  A new identity cannot harvest on
      //     a restored custom chain (its accounts hold no importance).
      const genPresetEntry = zip.getEntry('preset.yml');
      if (genPresetEntry && addressesEntry) {
        fs.writeFileSync(path.join(TARGET_DIR, 'preset.yml'), genPresetEntry.getData());
        restoredFiles.push('preset.yml');
        broadcastLog('[Restore] 📄 preset.yml (generated — node keys will be reused on next start)\n');
      }

      // 4) Restore nemesis/seed files
      const seedEntries = entries.filter(
        (e: any) => e.entryName.startsWith('nemesis/seed/') && !e.isDirectory,
      );
      for (const entry of seedEntries) {
        const destPath = path.join(TARGET_DIR, entry.entryName);
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, entry.getData());
        restoredFiles.push(entry.entryName);
        broadcastLog(`[Restore] 🌱 ${entry.entryName} (${entry.getData().length}B)\n`);
      }

      // 5) Restore nemesis/transactions files
      const txEntries = entries.filter(
        (e: any) => e.entryName.startsWith('nemesis/transactions/') && !e.isDirectory,
      );
      for (const entry of txEntries) {
        const destPath = path.join(TARGET_DIR, entry.entryName);
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, entry.getData());
        restoredFiles.push(entry.entryName);
        broadcastLog(`[Restore] 📦 ${entry.entryName} (${entry.getData().length}B)\n`);
      }

      // 6) Stage delegated harvesters (harvesters/<node>/harvesters.dat).
      //    nodes/ does not exist yet — it is regenerated by the next start's
      //    `symbol-bootstrap config`.  Stage the files in a pending dir; the
      //    start sequence installs them via installPendingHarvesters().
      const pendingHarvestersDir = path.join(TARGET_DIR, '.pending-harvesters');
      fs.rmSync(pendingHarvestersDir, { recursive: true, force: true });
      const harvesterEntries = entries.filter(
        (e: any) => e.entryName.startsWith('harvesters/') && !e.isDirectory,
      );
      for (const entry of harvesterEntries) {
        const destPath = path.join(pendingHarvestersDir, entry.entryName.replace(/^harvesters\//, ''));
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, entry.getData());
        restoredFiles.push(entry.entryName);
        broadcastLog(`[Restore] 🌾 ${entry.entryName} (${entry.getData().length}B — installed on next start)\n`);
      }

      // Also copy seed files to SEED_DIR for the share/join system
      const seedDir00 = path.join(SEED_DIR, '00000');
      fs.mkdirSync(seedDir00, { recursive: true });
      for (const entry of seedEntries) {
        const relativePath = entry.entryName.replace(/^nemesis\/seed\//, '');
        const destPath = path.join(SEED_DIR, relativePath);
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, entry.getData());
      }

      // 7) Full backup: stage block data + MongoDB (renamed, not copied —
      //    same filesystem).  Installed into the regenerated nodes/ layout by
      //    installPendingRestoreData() during the next start.
      const pendingRestoreDir = path.join(TARGET_DIR, '.pending-restore');
      fs.rmSync(pendingRestoreDir, { recursive: true, force: true });
      const extractedBlockdata = path.join(extractDir, 'blockdata');
      const extractedDatabases = path.join(extractDir, 'databases');
      let hasFullData = false;
      if (fs.existsSync(extractedBlockdata) || fs.existsSync(extractedDatabases)) {
        fs.mkdirSync(pendingRestoreDir, { recursive: true });
        if (fs.existsSync(extractedBlockdata)) {
          fs.renameSync(extractedBlockdata, path.join(pendingRestoreDir, 'blockdata'));
          restoredFiles.push('blockdata/');
        }
        if (fs.existsSync(extractedDatabases)) {
          fs.renameSync(extractedDatabases, path.join(pendingRestoreDir, 'databases'));
          restoredFiles.push('databases/');
        }
        // Containers run under their own uids — make restored data writable.
        try {
          execSync(`chmod -R a+rwX "${pendingRestoreDir}"`, { timeout: 600_000, stdio: 'pipe' });
        } catch { /* best effort */ }
        hasFullData = true;
        broadcastLog('[Restore] 📦 Block data & databases staged — installed on next start (chain height preserved)\n');
      }

      fastSync.releaseCompletedImport();
      cleanupStaging();

      broadcastLog(`[Restore] ✅ Restored ${restoredFiles.length} files successfully\n`);
      broadcastLog(hasFullData
        ? '[Restore] ℹ️  Full backup detected. Start the node to restore configs AND block data.\n'
        : '[Restore] ℹ️  Runtime data was cleared. Start the node to regenerate configs and sync from scratch.\n');

      res.json({
        success: true,
        restoredFiles,
        full: hasFullData,
        message: hasFullData
          ? 'Full backup restored. Start the node to apply — block data will be installed automatically.'
          : 'Backup restored successfully. Existing data was cleared. Start the node to apply.',
      });
    } catch (err: any) {
      cleanupStaging();
      broadcastLog(`[Restore] ❌ Failed: ${err.message}\n`);
      res.status(400).json({ error: `Failed to process backup ZIP: ${err.message}` });
    }
  });
  req.on('error', (err) => {
    cleanupStaging();
    if (!res.headersSent) res.status(500).json({ error: err.message });
  });
});

// =============================================================================
// Command endpoints
// =============================================================================

app.post('/api/commands/start', async (req, res) => {
  try {
    fastSync.assertStart();
    const { password, mode: requestedMode } = req.body as { password?: string; mode?: string };
    if (!password) {
      return res.status(400).json({ error: 'Network encryption password is required.' });
    }

    const isActiveProcessAlive = !!(activeProcess && !activeProcess.killed);
    if (isStartSequenceInFlight || networkStatus.state === 'starting' || isActiveProcessAlive) {
      const reason = isStartSequenceInFlight
        ? 'start-sequence-in-flight'
        : (networkStatus.state === 'starting' ? 'network-state-starting' : 'active-process-running');
      broadcastLog(`[System] Start rejected: another start is already in progress (${reason}).\n`);
      return res.status(409).json({
        error: 'Start is already in progress. Please wait for current startup to finish.',
        state: networkStatus.state,
        reason,
      });
    }
    isStartSequenceInFlight = true;

    // Save current config first
    broadcastLog('[System] Saving preset before start...\n');

    // Read preset and assembly from .ui-meta.json (or fall back to YAML)
    let basePreset = 'bootstrap';
    let assembly = 'dual';
    try {
      if (fs.existsSync(UI_META_PATH)) {
        const meta = JSON.parse(fs.readFileSync(UI_META_PATH, 'utf-8'));
        if (meta.preset) basePreset = String(meta.preset);
        if (meta.assembly) assembly = String(meta.assembly);
      } else {
        // Fallback: read from YAML (legacy flat format)
        const presetPath = path.join(SHARED_DIR, 'custom-preset.yml');
        const content = fs.readFileSync(presetPath, 'utf-8');
        const data = yaml.load(content) as Record<string, unknown>;
        if (data._preset) basePreset = String(data._preset);
        else if (data.preset) basePreset = String(data.preset);
        if (data._assembly) assembly = String(data._assembly);
        else if (data.assembly) assembly = String(data.assembly);
      }
    } catch {
      broadcastLog('[Warn] Could not read preset/assembly, using defaults\n');
    }

    broadcastLog(`[System] Base preset: ${basePreset}, Assembly: ${assembly}\n`);

    // ---------------------------------------------------------------
    // Determine start mode
    //
    //   restart  – Node was previously started and data is intact.
    //              Just do: symbol-bootstrap stop → symbol-bootstrap run.
    //              No config, no compose, no cleanup.
    //
    //   full     – First-time start, or config changed, or post-restore.
    //              Full sequence: config → compose → run (with patches).
    //
    // The caller can force a mode via `mode` body parameter.
    // Otherwise we auto-detect:
    //   - dataExists AND generatedPresetExists AND composeExists → "restart"
    //   - otherwise → "full"
    // ---------------------------------------------------------------
    const dataExists = anyNodeDataExists(TARGET_DIR);
    const generatedPresetExists = fs.existsSync(path.join(TARGET_DIR, 'preset.yml'));
    const composeExists = fs.existsSync(path.join(TARGET_DIR, 'docker', 'docker-compose.yml'));

    let startMode: 'restart' | 'full';
    if (requestedMode === 'full' || requestedMode === 'restart') {
      startMode = requestedMode;
    } else {
      // Auto-detect
      startMode = (dataExists && generatedPresetExists && composeExists) ? 'restart' : 'full';
    }

    if (fastSync.pending) startMode = 'full';
    broadcastLog(`[System] TARGET_DIR = ${TARGET_DIR}\n`);
    broadcastLog(`[System] Start mode: ${startMode} (data=${dataExists}, preset=${generatedPresetExists}, compose=${composeExists})\n`);
    const startSequence = async () => {

      // =================================================================
      // Crash-damage failsafe (unexpected shutdown / power loss)
      //
      //   A hard power-off can leave 0-byte block/state files that make
      //   catapult crash-loop on boot ("couldn't read from file" /
      //   "cache height is inconsistent with storage height").  Detect
      //   that before starting and require explicit recovery. Starting must
      //   never discard the only complete local chain automatically.
      // =================================================================
      {
        const crashDiag = diagnoseCrashDamage(TARGET_DIR);
        if (crashDiag.verdict === 'reset-required') {
          broadcastLog('[Recovery] ⚠️ Crash damage detected in node data:\n');
          for (const f of [...crashDiag.corruptBlockFiles, ...crashDiag.corruptStateFiles, ...crashDiag.corruptSpoolIndexes].slice(0, 10)) {
            broadcastLog(`[Recovery]   - ${f}\n`);
          }
          throw new Error('Crash damage detected. Run local recovery from Operations. Automatic seed reset is disabled.');
        } else if (crashDiag.orphanBlockFiles.length || crashDiag.orphanSpoolFiles.length) {
          // Harmless 0-byte leftovers — delete them so they cannot confuse
          // the index.dat height fix below.
          cleanCrashLeftovers(TARGET_DIR, { ...crashDiag, staleLocks: [] }, broadcastLog);
        }
      }

      // =================================================================
      // RESTART mode: simple stop → run, no config/compose/cleanup
      //
      //   This is the safe path for Stop → Start.  All data files
      //   (statedb, spool, databases, block data) are left intact.
      //   symbol-bootstrap stop ensures a clean shutdown,
      //   symbol-bootstrap run brings everything back up.
      // =================================================================
      if (startMode === 'restart') {
        broadcastLog('[System] ▶ Restart mode — using stop + run (no config/compose/cleanup)\n');

        // 1. Stop any running containers cleanly
        broadcastLog('[System] Step 1/3 – Stopping containers (symbol-bootstrap stop)...\n');
        try {
          await runBootstrapCommand('stop', [], {
            stateWhileRunning: 'starting',
            stateOnSuccess: 'starting',
          });
        } catch (e: any) {
          broadcastLog(`[System] Stop warning (non-fatal): ${e.message}\n`);
        }

        // 2. Minimal lock cleanup — only needed if stop didn't shut down cleanly.
        //    We do NOT touch spool, statedb, databases, state, etc.
        {
          const nodesDirRestart = path.join(TARGET_DIR, 'nodes');
          if (fs.existsSync(nodesDirRestart)) {
            for (const nodeName of fs.readdirSync(nodesDirRestart)) {
              const dataDir = path.join(nodesDirRestart, nodeName, 'data');
              if (!fs.existsSync(dataDir)) continue;

              // Remove lock files (safety net after unclean stop)
              for (const file of fs.readdirSync(dataDir)) {
                if (file.endsWith('.lock')) {
                  try {
                    fs.unlinkSync(path.join(dataDir, file));
                    broadcastLog(`[Cleanup] Removed lock: ${nodeName}/data/${file}\n`);
                  } catch { /* ignore */ }
                }
              }
              // Remove recovery flag
              const recFlag = path.join(dataDir, 'server-recovery.started');
              if (fs.existsSync(recFlag)) {
                try { fs.unlinkSync(recFlag); } catch { /* ignore */ }
                broadcastLog(`[Cleanup] Removed recovery flag: ${nodeName}\n`);
              }

              // Fix index.dat — if a crash left an unindexed block file,
              // update index.dat so catapult sees cache == storage height.
              const indexDatPath = path.join(dataDir, 'index.dat');
              const blockDir = path.join(dataDir, '00000');
              if (fs.existsSync(indexDatPath) && fs.existsSync(blockDir)) {
                try {
                  const indexBuf = fs.readFileSync(indexDatPath);
                  const chainHeight = Number(indexBuf.readBigUInt64LE(0));
                  let maxHeight = chainHeight;
                  for (;;) {
                    // A 0-byte file is crash debris, not a stored block —
                    // advancing index.dat into it would make catapult fail
                    // with "couldn't read from file" on boot.
                    const next = path.join(blockDir, String(maxHeight + 1).padStart(5, '0') + '.dat');
                    if (!fs.existsSync(next) || fs.statSync(next).size === 0) break;
                    maxHeight++;
                  }
                  if (maxHeight > chainHeight) {
                    const newBuf = Buffer.alloc(8);
                    newBuf.writeBigUInt64LE(BigInt(maxHeight), 0);
                    fs.writeFileSync(indexDatPath, newBuf);
                    broadcastLog(`[Cleanup] index.dat updated: height ${chainHeight} → ${maxHeight}\n`);
                  }
                } catch (e: any) {
                  broadcastLog(`[Cleanup] ⚠️ index.dat fix failed: ${e.message}\n`);
                }
              }
            }
          }
        }

        // 3. Re-apply rest-gateway hostname patch (in case compose file was regenerated)
        patchRestGatewayHostname(TARGET_DIR);

        // 3b. Apply Docker Host Mode patches (also needed on quick restart)
        patchDockerHostMode(TARGET_DIR);

        // 3c. Sync mutable node settings from custom-preset.yml → config-node.properties
        //     Restart mode skips `symbol-bootstrap config`, so changes like
        //     friendlyName, host, minFeeMultiplier etc. are NOT propagated to
        //     the generated config files.  Patch them here so Stop→Start
        //     picks up any UI changes without requiring a Full Reset.
        syncMutableNodeSettingsFromPreset(TARGET_DIR);

        // 3c2. Install delegated harvesters / block data staged by
        //      /api/restore (no-op unless a restore staged them).
        installPendingHarvesters(TARGET_DIR);
        await installPendingRestoreData(TARGET_DIR);

        // 3d. Official networks: re-assert official fork heights.
        //     Restart mode skips Step 4c4 of the full sequence, and earlier
        //     versions of hardenGeneratedConfigs may have clobbered them
        //     with the generic V3 defaults (e.g. uniqueAggregateTransactionHash=0,
        //     which stalls sync with Failure_Aggregate_V2_Prohibited).
        if (basePreset === 'testnet' || basePreset === 'mainnet') {
          try {
            broadcastLog(`[System] Re-asserting official ${basePreset} fork heights...\n`);
            const fetchedForkHeights = await fetchOfficialNetworkForkHeights(basePreset);
            const officialForkHeights = {
              ...getOfficialForkHeightsFallback(basePreset),
              ...fetchedForkHeights,
            };
            if (Object.keys(officialForkHeights).length > 0) {
              patchForkHeightsInGeneratedConfigs(TARGET_DIR, officialForkHeights);
            }
          } catch (e: any) {
            broadcastLog(`[Network] ⚠️  Fork height refresh failed (non-fatal): ${e.message}\n`);
          }
        }

        // 3e. Re-apply localNetworks/trustedHosts + nodeEqualityStrategy.
        //     These are documented as restart-only settings in the UI, but
        //     were previously only applied in the full config sequence.
        //     patchLocalNetworks() self-skips official presets & host mode.
        patchLocalNetworks(TARGET_DIR);

        sanitizeGeneratedIniFiles(TARGET_DIR);
        const restartVersion = resolveVersion(basePreset);
        applySavedCustomConfigValues(TARGET_DIR, restartVersion);
        hardenGeneratedConfigs(TARGET_DIR, restartVersion);
        applyVrfForkHeights(TARGET_DIR, restartVersion, basePreset);
        validateGeneratedConfigsOrThrow(TARGET_DIR, restartVersion);

        // 3f. Ensure the locally-built patched server image exists.
        //
        //     docker-compose.yml can reference symbol-server-patched:<tag>, which
        //     is built by ensurePatchedImage() and never exists in any registry.
        //     Full mode builds it in Step 0b, but restart mode used to go straight
        //     to `run`.  When /opt/symbol-target arrives already populated — from a
        //     network package, /api/restore, or a copy of another machine's target
        //     dir — the very first Start already satisfies the restart-mode
        //     condition (data + preset + compose all present) while this machine
        //     has never built that image.  Docker then treats the name as a
        //     registry reference and fails with "pull access denied".
        //
        //     ensurePatchedImage() inspects the image first and returns early when
        //     it is present, so an ordinary Stop → Start pays only one
        //     `docker image inspect`.
        const restartPatchedTag = await ensurePatchedImage(restartVersion);
        if (restartPatchedTag) {
          rewriteGeneratedPresetImages(TARGET_DIR, restartVersion, restartPatchedTag);
          patchDockerComposeImages(TARGET_DIR, restartVersion, restartPatchedTag);
        }
        // Existing nodes keep their rest.json across restarts; add the REST 2.5
        // keys so switching symbolRestImage does not need a full re-apply.
        patchRestJsonCompat(TARGET_DIR);

        // 4. Run containers
        broadcastLog('[System] Step 2/3 – Starting containers (symbol-bootstrap run)...\n');
        await runBootstrapCommand('run', ['-d'], {
          stateWhileRunning: 'starting',
          stateOnSuccess: 'running',
        });

        // 5. Re-apply rest-gateway patch + host mode patch + recreate (run may overwrite compose)
        {
          const composePath5b = path.join(TARGET_DIR, 'docker', 'docker-compose.yml');
          patchRestGatewayHostname(TARGET_DIR);
          patchDockerHostMode(TARGET_DIR);
          if (fs.existsSync(composePath5b)) {
            try {
              const { execSync: execSync5b } = await import('child_process');
              // When host mode is active, recreate api-node-0 and broker too
              // (they need the network_mode: host change applied)
              if (isDockerHostMode()) {
                execSync5b(
                  `docker compose -f "${composePath5b}" up -d --force-recreate api-node-0 broker rest-gateway 2>&1 || true`,
                  { timeout: 120_000, stdio: 'pipe' },
                );
                broadcastLog('[System] api-node-0, broker, rest-gateway recreated (host mode) ✓\n');
              } else {
                execSync5b(
                  `docker compose -f "${composePath5b}" up -d --force-recreate rest-gateway 2>&1 || true`,
                  { timeout: 60_000, stdio: 'pipe' },
                );
                broadcastLog('[System] rest-gateway recreated ✓\n');
              }
            } catch { /* non-fatal */ }
          }
        }

        // 6. Health check
        broadcastLog('\n[System] Step 3/3 – Waiting for node health...\n');
        try {
          const { execSync } = await import('child_process');
          execSync('docker network connect docker_default symbol-manager 2>/dev/null || true');
          NODE_REST_HOST = 'rest-gateway';
          broadcastLog('[System] Joined docker_default network — REST host set to rest-gateway.\n');
        } catch { /* already connected */ }
        broadcastLog(`[System] Polling http://${NODE_REST_HOST}:${NODE_REST_PORT}/node/health ...\n`);
        await waitForNodeHealth(90);

        // Auto-restart Explorer if needed
        if (isExplorerRunning() || explorerBuildStatus === 'built') {
          try {
            if (isExplorerRunning()) {
              broadcastLog('[Explorer] ♻️ ノード再起動を検出 — Explorerを自動再起動します...\n');
              const ns = readExplorerNamespaceFromPreset();
              const prevName = explorerNetworkName;
              const prevExtHost = explorerExternalHost;
              await startExplorerContainer(ns.namespaceName, ns.divisibility, 8090, prevName, prevExtHost);
            }
          } catch (e: any) {
            broadcastLog(`[Explorer] ⚠️ 自動再起動に失敗: ${e.message}\n`);
          }
        }

        return;  // Done — skip the full sequence below
      }

      // =================================================================
      // FULL mode: config → patch → compose → run
      //
      //   Used for first-time start, config changes, post-restore, etc.
      //   This is the original full sequence.
      // =================================================================
      broadcastLog('[System] ▶ Full mode — running config → compose → run\n');

      // ---------------------------------------------------------------
      // Pre-Step: Stop lingering containers & remove lock files
      //
      //   Full mode is used for first-time start (empty TARGET_DIR),
      //   post-restore, or forced reconfiguration.  Data files are
      //   either absent or already cleaned by the caller.
      //   We only need to stop any lingering containers and remove
      //   stale lock/recovery files so catapult starts cleanly.
      // ---------------------------------------------------------------
      {
        broadcastLog('[System] Pre-Step – Stopping lingering containers...\n');
        const { execSync: execSyncPre } = await import('child_process');

        // 1. docker compose down (if compose file exists)
        const composePathPre = path.join(TARGET_DIR, 'docker', 'docker-compose.yml');
        if (fs.existsSync(composePathPre)) {
          try {
            execSyncPre(
              `docker compose -f "${composePathPre}" down --remove-orphans 2>&1 || true`,
              { timeout: 90_000, stdio: 'pipe' },
            );
            broadcastLog('[System] Pre-Step – compose down complete.\n');
          } catch (e: any) {
            broadcastLog(`[Cleanup] Pre-Step – compose down warning: ${e.message}\n`);
          }
        }

        // 2. Explicit docker stop by known container names (fallback)
        for (const cname of ['api-node-0', 'api-node-0-broker', 'node', 'broker', 'rest-gateway', 'db']) {
          try {
            execSyncPre(`docker stop ${cname} 2>/dev/null || true`, { timeout: 30_000, stdio: 'pipe' });
          } catch { /* ignore */ }
        }

        // 3. Remove lock files and recovery flags from any existing nodes
        const nodesDirPre = path.join(TARGET_DIR, 'nodes');
        if (fs.existsSync(nodesDirPre)) {
          for (const nodeName of fs.readdirSync(nodesDirPre)) {
            const dataDir = path.join(nodesDirPre, nodeName, 'data');
            if (!fs.existsSync(dataDir)) continue;
            for (const file of fs.readdirSync(dataDir)) {
              if (file.endsWith('.lock')) {
                try {
                  fs.unlinkSync(path.join(dataDir, file));
                  broadcastLog(`[Cleanup] Removed lock: ${nodeName}/data/${file}\n`);
                } catch { /* ignore */ }
              }
            }
            const recoveryFlag = path.join(dataDir, 'server-recovery.started');
            if (fs.existsSync(recoveryFlag)) {
              try { fs.unlinkSync(recoveryFlag); } catch { /* ignore */ }
              broadcastLog(`[Cleanup] Removed recovery flag: ${nodeName}\n`);
            }
          }
        }

        broadcastLog('[Cleanup] Pre-Step complete. ✓\n');
      }

      // Step 0: Resolve catapult version
      const version = resolveVersion(basePreset);
      broadcastLog(`[System] Catapult version: ${version.id} (${version.serverImage})\n`);

      // Step 0b: Build patched image BEFORE config
      //   symbol-bootstrap config internally runs `docker run <serverImage>`
      //   to generate node certificates.  The V3 image (gcc-1.0.3.9) is
      //   missing /usr/catapult/deps/openssl.cnf, so we must build the
      //   patched image and update the preset YAML *before* config runs.
      broadcastLog('[System] Step 0/6 – Ensuring patched server image...\n');
      const patchedTag = await ensurePatchedImage(version);

      // Step 0c: Pre-patch mustache templates so nemgen sees all required props.
      //   The templates ship in the image at a fixed location and the build
      //   verifies they are there, so the copy patched here is always the copy
      //   the binary at Step 1 reads from.
      broadcastLog('[System] Step 0c – Pre-patching symbol-bootstrap templates...\n');

      const templatesFound = patchMustacheTemplates(version, basePreset);
      patchCertCaTemplates();

      //   Finding none means the image is not what the build produced. nemgen
      //   would then fail on a missing cache_database.maxLogFiles, so say what
      //   is wrong while the message can still be connected to the cause.
      if (templatesFound === 0 && version.configPatches.length > 0) {
        broadcastLog('[Pre-Patch] ⚠️  No symbol-bootstrap templates found in '
          + `${resolveBootstrapRoot()} — the manager image looks incomplete; `
          + 'nemgen may reject the generated config\n');
      }

      // Step 0c2: Emergency fallback — if the mustache template was not found
      // (e.g. different bootstrap install layout on join PC), directly patch
      // any already-generated config-node.properties files that may exist in
      // the target dir from a previous partial run.  This handles the case
      // where config was run previously and left nodes/ behind without maxLogFiles.
      if (version.configPatches.length > 0 || (version.postGenPatches?.length ?? 0) > 0) {
        const nodesDir = path.join(TARGET_DIR, 'nodes');
        if (fs.existsSync(nodesDir)) {
          broadcastLog('[System] Step 0c2 – Patching any pre-existing config files (pre-nemgen)...\n');
          patchGeneratedConfigs(TARGET_DIR, version, basePreset);
        }
      }

      // Step 0d: Single-currency mode — patch mustache template so that
      // harvestingMosaicId outputs currencyMosaicId.  This ensures nemgen
      // generates the nemesis block with harvestingMosaicId = currencyMosaicId
      // and importance based on the currency supply, preventing
      // Failure_Core_Importance_Block_Mismatch at node startup.
      // Skip for testnet/mainnet (official networks always use dual-currency).
      if (basePreset !== 'testnet' && basePreset !== 'mainnet') {
        patchMustacheForSingleCurrency();
      }

      // Step 0e: Promote networkProperties.chain / plugin values to the top
      // level of custom-preset.yml so symbol-bootstrap's mustache templates
      // pick them up.  The templates only read FLAT (root-level) keys; nested
      // values under networkProperties.chain are ignored for flat rendering.
      // Without this step, bootstrap's defaults (blockGenerationTargetTime=15s,
      // importanceGrouping=180, etc.) would override the user's settings,
      // causing a mismatch between the generated nemesis block and
      // config-network.properties → Failure_Core_Importance_Block_Mismatch.
      //
      // Skip for testnet/mainnet: official presets define their own values;
      // promoting custom overrides would cause state hash mismatches.
      if (basePreset !== 'testnet' && basePreset !== 'mainnet') {
        broadcastLog('[System] Step 0e – Promoting chain/plugin overrides to preset top level...\n');
        normalizePresetTopLevelOverrides(PRESET_PATH);
      } else {
        broadcastLog(`[System] Step 0e – Skipped (using ${basePreset} base preset — no custom chain overrides).\n`);
      }

      // Step 1: symbol-bootstrap config  (--upgrade to force regeneration)
      //   Reads custom-preset.yml which now has the patched image name.
      //   Note: --upgrade preserves existing data but skips nemesis seed generation
      //   when data/ doesn't exist.  Only use --upgrade when data/ already exists.
      //
      //   Post-restore scenario: TARGET_DIR has addresses.yml + nemesis/ but
      //   NO preset.yml or nodes/.  symbol-bootstrap sees non-empty target and
      //   tries to upgrade, but fails without preset.yml.
      //   --reset (-r) also fails inside Docker because it tries to rmdir
      //   the volume mount point itself (EBUSY).
      //   Instead, we stash the restored identity files, clear TARGET_DIR
      //   so config sees an empty directory, then restore identity files
      //   after config finishes.
      // Check for the actual nemesis block file, not just the directory.
      // An empty data/00000/ dir from a previous failed run must NOT trigger --upgrade,
      // because --upgrade skips nemgen → the node has no genesis block → crash.
      const isOfficialPreset = basePreset === 'testnet' || basePreset === 'mainnet';
      const dataExists = anyNodeDataExists(TARGET_DIR);
      const generatedPresetExists = fs.existsSync(path.join(TARGET_DIR, 'preset.yml'));
      const targetHasContent = fs.existsSync(TARGET_DIR) && fs.readdirSync(TARGET_DIR).length > 0;
      const forceFreshOfficialTarget = isOfficialPreset && targetHasContent && !dataExists;
      const needsReset = forceFreshOfficialTarget || (!generatedPresetExists && !dataExists && targetHasContent);

      // Stash restored identity files so config sees an empty target dir
      // NOTE: TARGET_DIR is a Docker volume mount, so fs.renameSync across
      // to /tmp fails with EXDEV.  Use copy + delete instead.
      const STASH_DIR = '/tmp/restore-stash';
      if (needsReset) {
        // forceFreshOfficialTarget also goes through the stash path: the
        // target is cleaned for a fresh config, but identity files
        // (addresses.yml, staged harvesters.dat) are stashed and restored
        // after config so a backup-restore keeps the node identity and its
        // delegators instead of silently regenerating new keys.
        if (forceFreshOfficialTarget) {
          broadcastLog(`[System] Official preset (${basePreset}) with stale generated artifacts detected — cleaning target for fresh config (identity files stashed).\n`);
        } else {
          broadcastLog('[System] Post-restore detected: stashing identity files for clean config...\n');
        }
        if (fs.existsSync(STASH_DIR)) fs.rmSync(STASH_DIR, { recursive: true, force: true });
        fs.mkdirSync(STASH_DIR, { recursive: true });
        // Staging dirs stay in place: symbol-bootstrap config only checks
        // target/preset.yml (verified in ConfigService), and .pending-restore
        // can hold gigabytes of block data that must not be copied to /tmp.
        const STASH_SKIP = new Set(['.pending-restore', '.pending-harvesters', '.restore-extract', '.restore-upload.zip', '.fast-sync']);
        const items = fs.readdirSync(TARGET_DIR).filter((i) => !STASH_SKIP.has(i));
        for (const item of items) {
          const src = path.join(TARGET_DIR, item);
          const dst = path.join(STASH_DIR, item);
          const stat = fs.statSync(src);
          if (stat.isDirectory()) {
            fs.cpSync(src, dst, { recursive: true });
            fs.rmSync(src, { recursive: true, force: true });
          } else {
            fs.copyFileSync(src, dst);
            fs.unlinkSync(src);
          }
        }
        broadcastLog(`[System] Stashed ${items.length} item(s): ${items.join(', ')}\n`);
      }

      broadcastLog(`[System] Step 1/6 – Generating configuration... (upgrade=${dataExists})\n`);

      // Fresh install: remove ALL bootstrap-generated values from custom-preset.yml.
      // When TARGET_DIR was wiped (or is empty), nemgen will generate a NEW
      // genesis block with a NEW generationHashSeed AND new mosaic IDs.
      // If custom-preset.yml still contains values from a previous run:
      //   - nemesisGenerationHashSeed → "nemesis block has invalid generation hash proof"
      //   - currencyMosaicId / harvestingMosaicId → "harvesting outflows (0)
      //     do not add up to power ten multiple of expected importance" because
      //     the old mosaic IDs in config don't match the newly generated nemesis
      // These will all be backfilled after config from the freshly generated preset.yml.
      //
      // IMPORTANT: When imported seed exists (join-node mode), these values came
      // from the ORIGIN network and MUST be preserved.  Clearing them would cause
      // symbol-bootstrap to generate new random values → mismatch with the
      // imported nemesis block → "invalid generation hash proof" or
      // "nemesis public key does not match network".
      const hasImportedSeedForStart = fs.existsSync(path.join(SEED_DIR, '00000', '00001.dat'));

      // ── Testnet / Mainnet: strip networkProperties from custom-preset.yml ──
      // When using an official network preset (testnet / mainnet), chain and
      // plugin parameters are defined by the base preset.  If our custom-preset.yml
      // contains networkProperties (e.g. from a previous custom network config),
      // they override the official values and cause:
      //   "nemesis block state hash does not match calculated state hash"
      // Only safe overrides: nodes, gateways, docker images, privateKeySecurityMode.
      if (basePreset === 'testnet' || basePreset === 'mainnet') {
        try {
          const officialDoc = yaml.load(fs.readFileSync(PRESET_PATH, 'utf-8')) as Record<string, unknown>;
          let stripped = false;
          // Remove networkProperties entirely — all chain/plugin/identity values
          // must come from the official base preset.
          if (officialDoc.networkProperties) { delete officialDoc.networkProperties; stripped = true; }
          // Also remove top-level promoted keys that normalizePresetTopLevelOverrides()
          // may have written (these override mustache template defaults).
          const DANGEROUS_TOP_KEYS = [
            'nemesisGenerationHashSeed', 'nemesisSignerPublicKey',
            'epochAdjustment', 'networkType', 'networkIdentifier',
            'currencyMosaicId', 'harvestingMosaicId',
            'totalChainImportance', 'initialCurrencyAtomicUnits',
            'blockGenerationTargetTime', 'blockTimeSmoothingFactor',
            'importanceGrouping', 'importanceActivityPercentage',
            'maxRollbackBlocks', 'maxDifficultyBlocks',
            'maxTransactionLifetime', 'maxBlockFutureTime',
            'maxTransactionsPerBlock', 'maxMosaicAtomicUnits',
            'minHarvesterBalance', 'maxHarvesterBalance',
            'minVoterBalance', 'votingSetGrouping',
            'maxVotingKeysPerAccount', 'minVotingKeyLifetime', 'maxVotingKeyLifetime',
            'harvestBeneficiaryPercentage', 'harvestNetworkPercentage',
            'harvestNetworkFeeSinkAddress', 'harvestNetworkFeeSinkAddressV1',
            'defaultDynamicFeeMultiplier',
            // Plugin keys
            'maxTransactionsPerAggregate', 'maxCosignaturesPerAggregate',
            'enableStrictCosignatureCheck', 'enableBondedAggregateSupport',
            'maxBondedTransactionLifetime',
            'lockedFundsPerAggregate', 'maxHashLockDuration',
            'maxSecretLockDuration', 'minProofSize', 'maxProofSize',
            'maxValueSize',
            'maxMosaicsPerAccount', 'maxMosaicDuration', 'maxMosaicDivisibility',
            'mosaicRentalFeeSinkAddress', 'mosaicRentalFeeSinkAddressV1', 'mosaicRentalFee',
            'maxNamespacesPerAccount', 'maxNameSize', 'maxNamespaceDepth',
            'maxChildNamespaces', 'minNamespaceDuration', 'maxNamespaceDuration',
            'namespaceGracePeriodDuration', 'reservedRootNamespaceNames',
            'namespaceRentalFeeSinkAddress', 'namespaceRentalFeeSinkAddressV1',
            'rootNamespaceRentalFeePerBlock', 'childNamespaceRentalFee',
            'maxMultisigDepth', 'maxCosignatoriesPerAccount', 'maxCosignedAccountsPerAccount',
            'maxAccountRestrictionValues', 'maxMosaicRestrictionValues',
            'maxMessageSize',
            // Finalization: mainnet ships treasuryReissuanceEpoch 481 plus an
            // ineligible-voter list; letting a custom preset override those
            // would break an official node.
            'finalizationSize', 'finalizationThreshold',
            'maxHashesPerPoint', 'prevoteBlocksMultiple', 'treasuryReissuanceEpoch',
            'treasuryReissuanceEpochIneligibleVoterAddresses',
          ] as const;
          for (const k of DANGEROUS_TOP_KEYS) {
            if (k in officialDoc) { delete (officialDoc as any)[k]; stripped = true; }
          }
          // Remove inflation (official networks have their own schedule)
          if (officialDoc.inflation) { delete officialDoc.inflation; stripped = true; }

          // Remove Docker image overrides — testnet/mainnet must use the
          // images defined by their base preset.  Stale image tags from a
          // previous custom-network session (e.g. gcc-1.0.3.6 / V2) would
          // cause version mismatches with the official chain.
          // symbolRestImage is kept: REST does not take part in consensus, and
          // the bundled bootstrap's default (symbol-rest:2.4.3, Node 16) is
          // older than the image the form selects.
          const IMAGE_KEYS = ['symbolServerImage', 'symbolServerToolsImage'] as const;
          for (const k of IMAGE_KEYS) {
            if (k === 'symbolServerImage' && version.id === 'custom-public-bnl') continue;
            if (k in officialDoc) { delete (officialDoc as any)[k]; stripped = true; }
          }

          if (stripped) {
            fs.writeFileSync(PRESET_PATH, yaml.dump(officialDoc, { lineWidth: -1 }), 'utf-8');
            broadcastLog(`[System] Stripped networkProperties & chain overrides from custom-preset.yml (using ${basePreset} base preset).\n`);
          }
        } catch (e: any) {
          broadcastLog(`[System] ⚠️  Could not strip network overrides: ${e.message}\n`);
        }
      }

      if (!dataExists && !generatedPresetExists && !hasImportedSeedForStart) {
        try {
          const freshDoc = yaml.load(fs.readFileSync(PRESET_PATH, 'utf-8')) as Record<string, unknown>;
          const freshNp = freshDoc?.networkProperties as Record<string, unknown> | undefined;
          const freshChain = (freshNp?.chain as Record<string, unknown> | undefined);
          let cleared = false;

          // Keys that are generated by nemgen / symbol-bootstrap and must NOT
          // be pre-set when creating a brand-new custom network.
          const NP_STALE_KEYS = ['nemesisGenerationHashSeed', 'nemesisSignerPublicKey'] as const;
          const CHAIN_STALE_KEYS = ['currencyMosaicId', 'harvestingMosaicId'] as const;

          for (const k of NP_STALE_KEYS) {
            if (freshNp?.[k]) { delete freshNp[k]; cleared = true; }
            if ((freshDoc as any)[k]) { delete (freshDoc as any)[k]; cleared = true; }
          }
          for (const k of CHAIN_STALE_KEYS) {
            if (freshChain?.[k]) { delete freshChain[k]; cleared = true; }
            if ((freshDoc as any)[k]) { delete (freshDoc as any)[k]; cleared = true; }
          }

          if (cleared) {
            fs.writeFileSync(PRESET_PATH, yaml.dump(freshDoc, { lineWidth: -1 }), 'utf-8');
            broadcastLog('[System] Cleared stale bootstrap-generated values from custom-preset.yml (fresh install).\n');
          }
        } catch (e: any) {
          broadcastLog(`[System] ⚠️  Could not clear stale keys: ${e.message}\n`);
        }
      } else if (hasImportedSeedForStart) {
        broadcastLog('[System] 📦 Join mode detected (imported seed exists) — preserving network identity keys in custom-preset.yml.\n');
      }

      const configArgs = [
        '-p', basePreset,
        '-a', assembly,
        '--password', password,
      ];
      if (!isOfficialPreset) {
        configArgs.splice(4, 0, '-c', 'custom-preset.yml');
      } else {
        broadcastLog(`[System] Official preset (${basePreset}) detected — using symbol-bootstrap defaults (no custom preset file).\n`);
      }
      // --upgrade when block data exists, OR when a restored identity pair
      // (preset.yml + addresses.yml) is present — bootstrap then takes the
      // upgrade path and reuses the backed-up keys.  Without --upgrade an
      // existing preset.yml makes config skip generation entirely
      // ("already exist, ignoring configuration") and nodes/ never appears.
      // Re-check on disk here: the stash step above may have moved them out.
      const canUpgradeFromIdentity =
        fs.existsSync(path.join(TARGET_DIR, 'preset.yml')) &&
        fs.existsSync(path.join(TARGET_DIR, 'addresses.yml'));
      if (dataExists || canUpgradeFromIdentity) {
        configArgs.push('--upgrade');
      }
      // needsReset: target was cleared above, no flag needed
      await runBootstrapCommand('config', configArgs, {
        stateWhileRunning: 'starting',
        stateOnSuccess: 'starting',
      });

      // After config, restore stashed identity files (overwrite generated ones)
      if (needsReset && fs.existsSync(STASH_DIR)) {
        // Restore addresses.yml (node private keys)
        const addrSrc = path.join(STASH_DIR, 'addresses.yml');
        if (fs.existsSync(addrSrc)) {
          fs.copyFileSync(addrSrc, path.join(TARGET_DIR, 'addresses.yml'));
          broadcastLog('[System] ✅ Restored backed-up addresses.yml (node identity preserved).\n');
        }
        // (Staged .pending-* dirs are excluded from the stash and remain in
        //  TARGET_DIR — they are installed later in the sequence.)
        // Restore nemesis/ directory (genesis block data) — ONLY if there is
        // a real backed-up addresses.yml (= this is a genuine backup-restore
        // scenario, not just stale crash debris).  When addresses.yml is absent
        // from the stash, nemesis was just leftover from a previous failed run
        // and the freshly-generated nemesis from nemgen should be kept.
        const nemSrc = path.join(STASH_DIR, 'nemesis');
        if (fs.existsSync(nemSrc) && fs.existsSync(addrSrc)) {
          const nemDst = path.join(TARGET_DIR, 'nemesis');
          if (fs.existsSync(nemDst)) fs.rmSync(nemDst, { recursive: true, force: true });
          fs.cpSync(nemSrc, nemDst, { recursive: true });
          broadcastLog('[System] ✅ Restored backed-up nemesis/ directory.\n');
        } else if (fs.existsSync(nemSrc)) {
          broadcastLog('[System] ⚠️  Skipped stale nemesis/ restore (no addresses.yml in stash — using freshly generated nemesis).\n');
        }
        // Clean up stash
        fs.rmSync(STASH_DIR, { recursive: true, force: true });
      }

      // Step 1b: Read generated MosaicIDs from config-network.properties
      //   and backfill them into custom-preset.yml for export/UI display.
      broadcastLog('[System] Step 1b – Reading generated MosaicIDs...\n');
      backfillMosaicIds(TARGET_DIR, basePreset);

      // Step 2: Rewrite generated preset + configs with patched image
      //   Must happen AFTER config so the generated preset.yml exists,
      //   and BEFORE compose so docker-compose.yml gets the patched tag.
      broadcastLog('[System] Step 2/6 – Rewriting generated configs with patched image...\n');
      // Also rewrite the generated preset.yml inside the target so that
      // compose picks up the patched image name.
      if (patchedTag) {
        rewriteGeneratedPresetImages(TARGET_DIR, version, patchedTag);
      }

      // Step 3: Patch generated properties files (version-dependent)
      broadcastLog(`[System] Step 3/6 – Patching generated config files (${version.configPatches.length} patch sets)...\n`);
      patchGeneratedConfigs(TARGET_DIR, version, basePreset);

      // Step 3b: Sync mutable node settings from custom-preset.yml.
      // This keeps Nodes page fields (host/friendlyName/minFeeMultiplier/etc.)
      // applied even when official presets run config without -c.
      broadcastLog('[System] Step 3b/6 – Syncing mutable node settings from preset...\n');
      syncMutableNodeSettingsFromPreset(TARGET_DIR);

      // Step 3b2: Install delegated harvesters staged by /api/restore.
      installPendingHarvesters(TARGET_DIR);

      // Step 3c: Remove malformed orphan INI lines before starting containers.
      broadcastLog('[System] Step 3c/6 – Sanitizing generated INI files...\n');
      sanitizeGeneratedIniFiles(TARGET_DIR);

      // Step 3d: Final safety net — enforce required config invariants.
      // This prevents startup failures when templates or previous runs left
      // missing/empty required properties.
      broadcastLog('[System] Step 3d/6 – Hardening generated config invariants...\n');
      hardenGeneratedConfigs(TARGET_DIR, version);
      applyVrfForkHeights(TARGET_DIR, version, basePreset);
      validateGeneratedConfigsOrThrow(TARGET_DIR, version);

      // Step 4: symbol-bootstrap compose (generates docker-compose.yml)
      broadcastLog('[System] Step 4/6 – Generating docker-compose.yml...\n');
      await runBootstrapCommand('compose', [
        '--password', password,
      ], {
        stateWhileRunning: 'starting',
        stateOnSuccess: 'starting',
      });

      // Step 4b: ALWAYS force-patch docker-compose.yml images to match custom-preset.yml
      broadcastLog('[System] Step 4b – Patching docker-compose.yml images...\n');
      forceCorrectDockerComposeImages(TARGET_DIR);
      patchRestGatewayHostname(TARGET_DIR);
      patchStopGracePeriod(TARGET_DIR);
      patchRestJsonApiNodeHost(TARGET_DIR);
      patchRestJsonCompat(TARGET_DIR);
      patchDockerHostMode(TARGET_DIR);
      // Expose CUSTOM_CONFIG_PATCHES keys via REST /network/properties by
      // injecting them into the gateway's config-network.properties copy.
      patchGatewayCustomConfigs(TARGET_DIR, version);
      // compose regenerates the REST gateway's config-network.properties copy.
      applyVrfForkHeights(TARGET_DIR, version, basePreset);

      // Step 4c: Overwrite peer files if joining an existing network
      //   Must happen AFTER compose because compose regenerates peers-*.json.
      let sourceUrl: string | undefined;
      let manualPeerUrls: string[] = [];
      let sourceFetchOk = true;
      try {
        const meta = fs.existsSync(UI_META_PATH)
          ? JSON.parse(fs.readFileSync(UI_META_PATH, 'utf-8'))
          : {};
        sourceUrl = meta.sourceNodeUrl;
        manualPeerUrls = readManualPeerUrlsFromPreset(PRESET_PATH);

        if (isOfficialPreset) {
          if (sourceUrl) {
            broadcastLog('[Peers] ℹ️  Ignoring sourceNodeUrl on official preset to avoid stale network overrides\n');
            sourceUrl = undefined;
          }

          broadcastLog(`[System] Step 4c – Refreshing peers from official ${basePreset} node list...\n`);
          const officialUrls = await fetchOfficialNetworkPeerUrls(basePreset);
          if (officialUrls.length > 0) {
            const replaced = await replacePeerFilesFromUrls(
              TARGET_DIR,
              officialUrls,
              `this file contains peers auto-generated from official ${basePreset} node list`,
            );
            if (replaced) {
              broadcastLog(`[Peers] ✅ Replaced peer files from official ${basePreset} list (${officialUrls.length} URLs)\n`);
            } else {
              broadcastLog(`[Peers] ⚠️  Official ${basePreset} list fetched but no valid peers resolved\n`);
            }
          } else {
            broadcastLog(`[Peers] ⚠️  Could not fetch official ${basePreset} node list\n`);
          }

          if (manualPeerUrls.length > 0) {
            broadcastLog('[Peers] ℹ️  Ignoring nodes[].peerNodeUrls on official preset to avoid stale peer pinning\n');
            manualPeerUrls = [];
          }
        }

        if (sourceUrl) {
          broadcastLog('[System] Step 4c – Fetching peers from source node...\n');
          sourceFetchOk = await fetchAndWritePeerFiles(TARGET_DIR, sourceUrl);
          if (!sourceFetchOk) {
            // Loud, because everything this step configures is now missing:
            // the peer list, and the source network's [fork_heights] (which
            // nothing else supplies — networkPropertiesToConfig ignores them).
            broadcastLog(`[Peers] ❌ ソースノード ${sourceUrl} に到達できませんでした。\n`);
            broadcastLog('[Peers] ❌ ピア一覧と fork_heights が参加元の値に更新されていません。\n');
            broadcastLog('[Peers] ❌ ソースノードを起動してから「設定を完全適用して起動」をやり直してください。\n');
          }
        }
        if (manualPeerUrls.length > 0) {
          broadcastLog('[System] Step 4c – Merging peers from node-level Peer Node URLs...\n');
          await mergeManualPeerUrlsIntoPeerFiles(TARGET_DIR, manualPeerUrls);
        }
      } catch (e: any) {
        broadcastLog(`[Peers] ⚠️  Peer fetch failed (non-fatal): ${e.message}\n`);
      }

      // Deliberately OUTSIDE the try above: a node with an empty peer list can
      // never sync (catapult only pulls chain data over outbound connections to
      // knownPeers), so this must fail the Start instead of being swallowed as
      // "non-fatal" and coming up into a height that never advances.
      // Only enforced when this node is meant to have peers.  A node that
      // created its own network legitimately runs with an empty peer list until
      // somebody joins, so an empty list is only a failure when the user asked
      // to join something (sourceNodeUrl) or pinned peers (peerNodeUrls).
      if (!isOfficialPreset && (sourceUrl || manualPeerUrls.length > 0)) {
        const peerCount = countConfiguredP2pPeers(TARGET_DIR);
        if (peerCount === 0) {
          throw new Error(
            'ピアが 1 件も設定されていないため起動を中止しました。'
            + (sourceUrl && !sourceFetchOk
              ? ` ソースノード ${sourceUrl} に到達できませんでした。ソースノードを起動してからやり直してください。`
              : ' 設定したピアを 1 件も解決できませんでした。Peer Node URLs を確認してください。')
            + ' この状態で起動してもブロック同期は進みません。'
          );
        }
        broadcastLog(`[Peers] ✅ ピア設定を確認: ${peerCount} 件\n`);
      }

      // Step 4c2: Write config-inflation.properties from .ui-meta.json.
      //   Unconditional: the schedule is local configuration, so it must be
      //   applied whether or not the source node happened to be reachable,
      //   and whether or not this is a join node.
      broadcastLog('[System] Step 4c2 – Applying inflation schedule...\n');
      patchInflationConfig(TARGET_DIR);

      // Step 4c3: Refresh live peer public keys.
      //   symbol-bootstrap config regenerates peers-p2p.json with keys stored
      //   in its internal network config.  If a peer was rebuilt (new keypair),
      //   the stored key is stale → Verify_Error on every P2P connection.
      //   This step fetches each peer's actual public key via their REST API
      //   (port 3000) and patches peers-p2p.json if the key has changed.
      //   Runs for ALL nodes (not just join-nodes) and is non-fatal.
      try {
        broadcastLog('[System] Step 4c3 – Refreshing live peer public keys...\n');
        await refreshLivePeerKeys(TARGET_DIR);
      } catch (e: any) {
        broadcastLog(`[Peers] ⚠️  Peer key refresh failed (non-fatal): ${e.message}\n`);
      }

      if (isOfficialPreset) {
        try {
          broadcastLog(`[System] Step 4c4 – Refreshing official ${basePreset} fork heights...\n`);
          const fetchedForkHeights = await fetchOfficialNetworkForkHeights(basePreset);
          const fallbackForkHeights = getOfficialForkHeightsFallback(basePreset);
          const officialForkHeights = {
            ...fallbackForkHeights,
            ...fetchedForkHeights,
          };
          if (Object.keys(officialForkHeights).length > 0) {
            if (Object.keys(fetchedForkHeights).length === 0 && Object.keys(fallbackForkHeights).length > 0) {
              broadcastLog(`[Network] ℹ️  Using fallback official ${basePreset} fork heights\n`);
            }

            patchForkHeightsInGeneratedConfigs(TARGET_DIR, officialForkHeights);

            try {
              const presetDoc = yaml.load(fs.readFileSync(PRESET_PATH, 'utf-8')) as Record<string, unknown>;
              if (!presetDoc.networkProperties) presetDoc.networkProperties = {};
              const np = presetDoc.networkProperties as Record<string, unknown>;
              np.forkHeights = { ...(np.forkHeights as Record<string, unknown> | undefined), ...officialForkHeights };
              fs.writeFileSync(PRESET_PATH, yaml.dump(presetDoc, { lineWidth: 120, noRefs: true, quotingType: "'", forceQuotes: false }), 'utf-8');
              broadcastLog(`[Network] ✅ Saved official ${basePreset} fork heights to custom-preset.yml\n`);
            } catch (e: any) {
              broadcastLog(`[Network] ⚠️  Could not persist official fork heights: ${e.message}\n`);
            }
          } else {
            broadcastLog(`[Network] ⚠️  Could not fetch official ${basePreset} fork heights\n`);
          }
        } catch (e: any) {
          broadcastLog(`[Network] ⚠️  Official fork-height refresh failed (non-fatal): ${e.message}\n`);
        }
      }

      // Step 4c5: Patch config-node.properties so that the Docker subnet is
      //           listed in trustedHosts / localNetworks (REST gateway access).
      broadcastLog('[System] Step 4c5 – Patching localNetworks & generating REST cert...\n');
      patchLocalNetworks(TARGET_DIR);
      generateRestGatewayCert(TARGET_DIR);

      // Step 4d: Install nemesis seed data
      //   Priority: 1) Imported seed files from network admin (shared/seed/)
      //             2) REST API reconstruction (fallback, may not work for all networks)
      {
        if (isOfficialPreset) {
          broadcastLog(`[System] Step 4d – Skipped for official preset (${basePreset}); keeping bootstrap-provided nemesis data.\n`);
        } else if (dataExists) {
          // installImportedSeed() resets data/index.dat to 1 and wipes
          // statedb — running it over an existing chain (e.g. after a
          // full-backup restore or a config --upgrade start) would destroy
          // the chain state.  Existing block data always already contains
          // the genesis block, so nothing needs installing.
          broadcastLog('[System] Step 4d – Skipped (existing chain data present; genesis already in block store).\n');
        } else {
          const importedSeedDir = path.join(SEED_DIR, '00000');
          const hasImportedSeed = fs.existsSync(path.join(importedSeedDir, '00001.dat'));
          if (hasImportedSeed) {
            try {
              broadcastLog('[System] Step 4d – Installing imported nemesis seed...\n');
              await installImportedSeed(TARGET_DIR, fastSync.pending);
            } catch (e: any) {
              broadcastLog(`[Nemesis] ⚠️  Seed install failed: ${e.message}\n`);
              broadcastLog(`[Nemesis] ⚠️  Stack: ${e.stack}\n`);
              throw e;
            }
          } else if (sourceUrl) {
            try {
              broadcastLog('[System] Step 4d – No imported seed found; attempting REST API reconstruction...\n');
              await fetchAndBuildNemesisSeed(TARGET_DIR, sourceUrl, fastSync.pending);
            } catch (e: any) {
              broadcastLog(`[Nemesis] ⚠️  Nemesis rebuild failed: ${e.message}\n`);
              broadcastLog(`[Nemesis] ⚠️  Stack: ${e.stack}\n`);
              throw e;
            }
          } else {
            broadcastLog('[System] Step 4d – No imported seed and no source node URL; using local generation.\n');
          }
        }
      }

      // Step 4e: Guarantee genesis block data exists in each node's seed/00000/.
      //
      //   The catapult container's start.sh (and the catapult binary itself)
      //   copies seed/00000/* → data/00000/ on first boot.  If we pre-populate
      //   data/00000/ here, catapult's copy uses std::filesystem::copy_file
      //   (no-overwrite) and crashes with "cannot copy file: File exists".
      //
      //   Therefore:
      //     - ALWAYS update nodes/*/seed/00000/ (the copy SOURCE)
      //     - Only update data/00000/ when it already has content (upgrade/
      //       restart scenario where the container would SKIP the copy).
      //   On a fresh start data/00000/ is empty → container handles the copy.
      {
        if (isOfficialPreset) {
          broadcastLog(`[System] Step 4e – Skipped manual seed overwrite for official preset (${basePreset}).\n`);
        } else {
        const nemSeedDir00 = path.join(TARGET_DIR, 'nemesis', 'seed', '00000');
        const nodesBaseDir  = path.join(TARGET_DIR, 'nodes');
        const seed00001     = path.join(nemSeedDir00, '00001.dat');
        if (fs.existsSync(seed00001) && fs.existsSync(nodesBaseDir)) {
          broadcastLog('[System] Step 4e – Installing genesis block to node seed directories...\n');
          const seedFiles = fs.readdirSync(nemSeedDir00);
          for (const nodeName of fs.readdirSync(nodesBaseDir)) {
            const nodeDir       = path.join(nodesBaseDir, nodeName);
            const nodeSeedDir00 = path.join(nodeDir, 'seed', '00000');
            const nodeDataDir   = path.join(nodeDir, 'data');
            const nodeDataDir00 = path.join(nodeDataDir, '00000');

            // Always update the node's seed/ directory (catapult's copy source)
            fs.mkdirSync(nodeSeedDir00, { recursive: true });
            for (const f of seedFiles) {
              fs.copyFileSync(path.join(nemSeedDir00, f), path.join(nodeSeedDir00, f));
            }
            for (const f of ['index.dat', 'proof.index.dat']) {
              const src = path.join(TARGET_DIR, 'nemesis', 'seed', f);
              if (fs.existsSync(src)) fs.copyFileSync(src, path.join(nodeDir, 'seed', f));
            }
            broadcastLog(`[System] ✅ ${nodeName}/seed/00000/ updated: ${seedFiles.join(', ')}\n`);

            // Only copy into data populated during this fresh setup. A restart
            // or backup restore must retain its synchronized proofs and indexes.
            const dataHasBlocks = fs.existsSync(path.join(nodeDataDir00, '00001.dat'));
            if (dataHasBlocks && !dataExists && !fastSync.pending) {
              for (const f of seedFiles) {
                // Skip overwriting hashes.dat if the existing one is larger —
                // it contains hashes for blocks generated beyond genesis.
                // Overwriting with the shorter seed version causes:
                //   "couldn't seek past end of file ./data/00000/hashes.dat"
                if (f === 'hashes.dat') {
                  const existingPath = path.join(nodeDataDir00, f);
                  if (fs.existsSync(existingPath)) {
                    const existingSize = fs.statSync(existingPath).size;
                    const seedSize = fs.statSync(path.join(nemSeedDir00, f)).size;
                    if (existingSize >= seedSize) {
                      broadcastLog(`[System]   Skipping hashes.dat (existing ${existingSize}B ≥ seed ${seedSize}B)\n`);
                      continue;
                    }
                  }
                }
                fs.copyFileSync(path.join(nemSeedDir00, f), path.join(nodeDataDir00, f));
              }
              broadcastLog(`[System] ✅ ${nodeName}/data/00000/ updated (upgrade mode)\n`);
            }

            // Remove stale lock files (prevents false recovery-mode on startup)
            for (const lf of ['server.lock', 'broker.lock', 'recovery.lock']) {
              const lfPath = path.join(nodeDataDir, lf);
              if (fs.existsSync(lfPath)) {
                fs.rmSync(lfPath, { force: true });
                broadcastLog(`[System]   Removed stale lock: ${lf}\n`);
              }
            }
          }
        } else {
          broadcastLog('[System] Step 4e – nemesis/seed/00000/00001.dat not found, skipping\n');
        }
        }
      }

      // Step 4f: Re-apply generationHashSeed from custom-preset.yml to all
      //   config-network.properties files (nodes + gateways).
      //   At this point gateways/ already exists (created by Step 4 compose).
      //   This is the final safety net for join-PC scenarios where a previous
      //   bootstrap run generated a different genesis hash:
      //     • Step 1b already patched nodes/ (before compose)
      //     • Step 4c patched both nodes/ and gateways/ via fetchAndWritePeerFiles
      //       (only when sourceUrl was reachable at start time)
      //     • This step guarantees gateways/ are correct even if Step 4c failed
      //       or sourceUrl was not set, by reading directly from custom-preset.yml.
      {
        if (isOfficialPreset) {
          broadcastLog(`[System] Step 4f – Skipped for official preset (${basePreset}); preserving bootstrap generation hash and mosaic IDs.\n`);
        } else {
        try {
          const presetDocForHash = yaml.load(fs.readFileSync(PRESET_PATH, 'utf-8')) as Record<string, unknown>;
          const npForHash = presetDocForHash?.networkProperties as Record<string, unknown> | undefined;
          const hashForStep4f = (npForHash?.nemesisGenerationHashSeed as string | undefined)?.trim()?.toUpperCase();
          // In join-node mode, also enforce correct mosaic IDs from custom-preset.yml.
          // backfillMosaicIds (Step 1b) already patched nodes/ but gateways/ was not
          // yet created at that point.  Re-apply here now that gateways/ exists.
          const chainForStep4f = (npForHash?.chain as Record<string, unknown> | undefined) ?? {};
          const currencyRaw4f = String(chainForStep4f.currencyMosaicId ?? '').trim();
          const harvestRaw4f = String(chainForStep4f.harvestingMosaicId ?? '').trim();
          const currencyFor4f = currencyRaw4f ? mosaicIdProperty(currencyRaw4f) : '';
          const harvestFor4f = harvestRaw4f ? mosaicIdProperty(harvestRaw4f) : '';
          const patchCfg4f = (cfgPath: string): void => {
            if (!fs.existsSync(cfgPath)) return;
            let c = fs.readFileSync(cfgPath, 'utf-8');
            let changed4f = false;
            if (hashForStep4f) {
              const m4f = c.match(/^generationHashSeed\s*=\s*(\S+)/m);
              if (m4f && m4f[1].trim().toUpperCase() !== hashForStep4f) {
                c = c.replace(/^(generationHashSeed\s*=\s*)\S+/m, `$1${hashForStep4f}`);
                changed4f = true;
                broadcastLog(`[Step4f] generationHashSeed patched in ${path.relative(TARGET_DIR, cfgPath)}\n`);
              }
            }
            if (currencyFor4f) {
              const mc = c.match(/^currencyMosaicId\s*=\s*(\S+)/m);
              if (mc && mc[1].trim() !== currencyFor4f) {
                c = c.replace(/^(currencyMosaicId\s*=\s*)\S+/m, `$1${currencyFor4f}`);
                changed4f = true;
                broadcastLog(`[Step4f] currencyMosaicId patched in ${path.relative(TARGET_DIR, cfgPath)}\n`);
              }
            }
            if (harvestFor4f) {
              const mh = c.match(/^harvestingMosaicId\s*=\s*(\S+)/m);
              if (mh && mh[1].trim() !== harvestFor4f) {
                c = c.replace(/^(harvestingMosaicId\s*=\s*)\S+/m, `$1${harvestFor4f}`);
                changed4f = true;
                broadcastLog(`[Step4f] harvestingMosaicId patched in ${path.relative(TARGET_DIR, cfgPath)}\n`);
              }
            }
            if (changed4f) fs.writeFileSync(cfgPath, c, 'utf-8');
          };
          const nodesDir4f = path.join(TARGET_DIR, 'nodes');
          if (fs.existsSync(nodesDir4f)) {
            for (const nn of fs.readdirSync(nodesDir4f)) {
              for (const cd of ['server-config', 'broker-config']) {
                patchCfg4f(path.join(nodesDir4f, nn, cd, 'resources', 'config-network.properties'));
              }
            }
          }
          const gwDir4f = path.join(TARGET_DIR, 'gateways');
          if (fs.existsSync(gwDir4f)) {
            for (const gw of fs.readdirSync(gwDir4f)) {
              patchCfg4f(path.join(gwDir4f, gw, 'api-node-config', 'config-network.properties'));
            }
          }
        } catch (e: any) {
          broadcastLog(`[GenerationHash] Step 4f warning: ${e.message}\n`);
        }
        }
      }

      // Step 4f2: Install block data + MongoDB staged by a full-backup
      //   restore.  Runs after the nemesis seed steps (4d/4e) so nothing
      //   overwrites the restored chain files afterwards.
      await installPendingRestoreData(TARGET_DIR);

      applySavedCustomConfigValues(TARGET_DIR, version);
      await fastSync.install();

      // Step 4g: Stop existing node containers, then remove stale lock files
      //   before running.  This is a safety net for the full mode.
      {
        const { execSync: execSync4g } = await import('child_process');
        const composePath4g = path.join(TARGET_DIR, 'docker', 'docker-compose.yml');
        broadcastLog('[System] Step 4g – Stopping containers before run...\n');
        if (fs.existsSync(composePath4g)) {
          try {
            execSync4g(
              `docker compose -f "${composePath4g}" down --remove-orphans 2>&1 || true`,
              { timeout: 90_000, stdio: 'pipe' },
            );
          } catch { /* ignore */ }
        }
        for (const cname of ['api-node-0', 'api-node-0-broker', 'node', 'broker', 'rest-gateway', 'db']) {
          try {
            execSync4g(`docker stop ${cname} 2>/dev/null || true`, { timeout: 30_000, stdio: 'pipe' });
          } catch { /* ignore */ }
        }
        // Remove locks + recovery flags
        const nodesDir4g = path.join(TARGET_DIR, 'nodes');
        if (fs.existsSync(nodesDir4g)) {
          for (const nodeName of fs.readdirSync(nodesDir4g)) {
            const dataDir = path.join(nodesDir4g, nodeName, 'data');
            if (!fs.existsSync(dataDir)) continue;
            for (const file of fs.readdirSync(dataDir)) {
              if (file.endsWith('.lock')) {
                try { fs.unlinkSync(path.join(dataDir, file)); } catch { /* ignore */ }
              }
            }
            const recFlag4g = path.join(dataDir, 'server-recovery.started');
            if (fs.existsSync(recFlag4g)) {
              try { fs.unlinkSync(recFlag4g); } catch { /* ignore */ }
            }
          }
        }
        broadcastLog('[System] Step 4g – Ready for run.\n');
      }

      // Step 5: symbol-bootstrap run (docker-compose up -d)
      broadcastLog('[System] Step 5/6 – Starting docker containers...\n');
      await runBootstrapCommand('run', [
        '-d',
      ], {
        stateWhileRunning: 'starting',
        stateOnSuccess: 'running',
      });

      // Step 5b: Re-apply rest-gateway hostname patch + force-recreate.
      //
      //   symbol-bootstrap run may internally re-invoke `compose` before
      //   calling docker compose up, regenerating docker-compose.yml and
      //   overwriting the Step 4b patches.  We re-apply patchRestGatewayHostname
      //   here (after run) and force-recreate only the rest-gateway container
      //   so it starts WITHOUT hostname: api-node-0 and WITHOUT the
      //   self-referential /etc/hosts entry that causes ECONNREFUSED 7900.
      {
        broadcastLog('[System] Step 5b – Re-applying rest-gateway hostname patch...\n');
        const composePath5b = path.join(TARGET_DIR, 'docker', 'docker-compose.yml');
        patchRestGatewayHostname(TARGET_DIR);
        patchDockerHostMode(TARGET_DIR);
        if (fs.existsSync(composePath5b)) {
          try {
            const { execSync: execSync5b } = await import('child_process');
            if (isDockerHostMode()) {
              const out5b = execSync5b(
                `docker compose -f "${composePath5b}" up -d --force-recreate api-node-0 broker rest-gateway 2>&1 || true`,
                { timeout: 120_000, stdio: 'pipe' },
              ).toString().trim();
              if (out5b) broadcastLog(`[System] Step 5b – ${out5b.slice(0, 300)}\n`);
              broadcastLog('[System] Step 5b – api-node-0, broker, rest-gateway recreated (host mode) ✓\n');
            } else {
              const out5b = execSync5b(
                `docker compose -f "${composePath5b}" up -d --force-recreate rest-gateway 2>&1 || true`,
                { timeout: 60_000, stdio: 'pipe' },
              ).toString().trim();
              if (out5b) broadcastLog(`[System] Step 5b – ${out5b.slice(0, 300)}\n`);
              broadcastLog('[System] Step 5b – rest-gateway recreated without hostname: api-node-0 ✓\n');
            }
          } catch (e: any) {
            broadcastLog(`[System] Step 5b – Warning: force-recreate rest-gateway failed: ${e.message}\n`);
          }
        }
      }

      // Step 6: Wait for node health
      //   symbol-manager and rest-gateway are on different Docker networks.
      //   Join the docker_default network so we can reach rest-gateway at
      //   its container name (or IP).  Then use the REST gateway's container
      //   IP for health checks.
      broadcastLog('\n[System] Containers started. Waiting for node health...\n');

      // Join the docker_default network so health check can reach REST gateway
      try {
        const { execSync } = await import('child_process');
        execSync('docker network connect docker_default symbol-manager 2>/dev/null || true');
        NODE_REST_HOST = 'rest-gateway';
        broadcastLog('[System] Joined docker_default network — REST host set to rest-gateway.\n');
      } catch { /* already connected or network unavailable */ }

      broadcastLog(`[System] Polling http://${NODE_REST_HOST}:${NODE_REST_PORT}/node/health ...\n`);
      await waitForNodeHealth(90);    // up to 90 seconds

      // Step 6b: Auto-restart Explorer if it was previously running
      //   When the node is reconfigured (e.g. namespace changed), the Explorer
      //   must be restarted with the new config.  We read the namespace from
      //   custom-preset.yml so the user doesn't have to manually restart it.
      if (isExplorerRunning() || explorerBuildStatus === 'built') {
        try {
          const wasRunning = isExplorerRunning();
          if (wasRunning) {
            broadcastLog('[Explorer] ♻️ ノード再構成を検出 — Explorerを自動再起動します...\n');
          }
          if (wasRunning) {
            const ns = readExplorerNamespaceFromPreset();
            // Preserve the user's previously-set network name
            const prevName = explorerNetworkName;
            const prevExtHost = explorerExternalHost;
            await startExplorerContainer(ns.namespaceName, ns.divisibility, 8090, prevName, prevExtHost);
          }
        } catch (e: any) {
          broadcastLog(`[Explorer] ⚠️ 自動再起動に失敗: ${e.message}\n`);
        }
      }
    };

    // Fire-and-forget
    startSequence()
      .catch((err) => {
        networkStatus.state = 'error';
        broadcastStatus();
        broadcastLog(`[Error] Start failed: ${err.message}\n`);
      })
      .finally(() => {
        isStartSequenceInFlight = false;
      });

    res.json({ success: true, message: 'Start command initiated.' });
  } catch (err: any) {
    isStartSequenceInFlight = false;
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/commands/stop', async (_req, res) => {
  try {
    runBootstrapCommand('stop', [], {
      stateWhileRunning: 'stopping',
      stateOnSuccess: 'stopped',
    }).catch((err) => {
      broadcastLog(`[Error] Stop failed: ${err.message}\n`);
    });
    res.json({ success: true, message: 'Stop command initiated.' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/commands/healthCheck', async (_req, res) => {
  try {
    runBootstrapCommand('healthCheck', []).catch((err) => {
      broadcastLog(`[Error] HealthCheck failed: ${err.message}\n`);
    });
    res.json({ success: true, message: 'HealthCheck command initiated.' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/commands/resetData', async (_req, res) => {
  try {
    // Clear imported seed files so the next Start does not re-install the
    // old Join seed over whatever bootstrap regenerates.
    // target/nemesis/seed/ is preserved by symbol-bootstrap resetData and will
    // be used directly on the next Start when no SEED_DIR is present.
    if (fs.existsSync(SEED_DIR)) {
      broadcastLog('[Reset] Removing imported seed files...\n');
      fs.rmSync(SEED_DIR, { recursive: true, force: true });
      broadcastLog('[Reset] ✅ Seed files removed\n');
    }
    runBootstrapCommand('resetData', [], {
      stateWhileRunning: 'stopping',
      stateOnSuccess: 'stopped',
    }).catch((err) => {
      broadcastLog(`[Error] ResetData failed: ${err.message}\n`);
    });
    res.json({ success: true, message: 'ResetData command initiated.' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Full reset — stop everything, delete target dir, seeds, ui-meta, Explorer
app.post('/api/commands/fullReset', async (_req, res) => {
  try {
    broadcastLog('\n[System] ========== FULL RESET ==========\n');
    networkStatus.state = 'stopping';
    broadcastStatus();

    const { execSync } = await import('child_process');

    // 0. Stop and remove Explorer container + image
    broadcastLog('[Reset] Removing Explorer...\n');
    await cleanupExplorer(true);  // removeImage=true

    // 1. Stop V2 containers (docker compose down) if they exist
    const composePath = path.join(TARGET_DIR, 'docker', 'docker-compose.yml');
    if (fs.existsSync(composePath)) {
      broadcastLog('[Reset] Stopping V2 containers...\n');
      try {
        execSync(`docker compose -f "${composePath}" down --remove-orphans`, {
          timeout: 60_000,
          stdio: 'pipe',
        });
        broadcastLog('[Reset] ✅ V2 containers stopped\n');
      } catch (e: any) {
        broadcastLog(`[Reset] ⚠️  docker compose down: ${e.message}\n`);
      }
    }

    // 2. symbol-bootstrap stop (for V1 / any leftover)
    try {
      // The installed binary, not npx: this ran an unpinned registry version,
      // which could stop containers under a different project name than the one
      // the launcher started.
      execSync(`"${BOOTSTRAP_BIN}" stop -t "${TARGET_DIR}"`, {
        cwd: '/',
        timeout: 60_000,
        stdio: 'pipe',
      });
      broadcastLog('[Reset] ✅ symbol-bootstrap stop completed\n');
    } catch {
      // May fail if nothing is running — that's fine
    }

    // 3. Kill any leftover Docker containers that may hold mounts on target dir
    try {
      const containers = execSync(
        `docker ps -a --filter "label=com.docker.compose.project=docker" -q`,
        { timeout: 15_000, stdio: 'pipe' }
      ).toString().trim();
      if (containers) {
        broadcastLog('[Reset] Force-removing leftover containers...\n');
        execSync(`docker rm -f ${containers.split('\n').join(' ')}`, {
          timeout: 30_000,
          stdio: 'pipe',
        });
        broadcastLog('[Reset] ✅ Leftover containers removed\n');
      }
    } catch { /* ignore */ }

    // 3b. Remove docker network created by compose
    try {
      execSync('docker network rm docker_default 2>/dev/null || true', {
        timeout: 15_000,
        stdio: 'pipe',
      });
    } catch { /* ignore */ }

    // 3c. Unmount any overlay/volume mounts on TARGET_DIR
    try {
      execSync(`umount "${TARGET_DIR}" 2>/dev/null || true`, {
        timeout: 10_000,
        stdio: 'pipe',
      });
    } catch { /* ignore */ }

    // 3d. Wait a moment for mounts to release
    await new Promise(r => setTimeout(r, 2000));

    // 3e. Remove target directory — retry with shell rm -rf on EBUSY
    if (fs.existsSync(TARGET_DIR)) {
      broadcastLog(`[Reset] Removing ${TARGET_DIR}...\n`);
      try {
        fs.rmSync(TARGET_DIR, { recursive: true, force: true });
      } catch (rmErr: any) {
        if (rmErr.code === 'EBUSY') {
          broadcastLog('[Reset] ⚠️  EBUSY — retrying with shell rm -rf...\n');
          // Find and unmount any sub-mounts
          try {
            execSync(`grep "${TARGET_DIR}" /proc/mounts | awk '{print $2}' | sort -r | xargs -r umount 2>/dev/null || true`, {
              timeout: 10_000, stdio: 'pipe',
            });
          } catch { /* ignore */ }
          await new Promise(r => setTimeout(r, 1000));
          try {
            execSync(`rm -rf "${TARGET_DIR}"`, { timeout: 30_000, stdio: 'pipe' });
          } catch (rm2: any) {
            // Last resort: empty the directory contents even if dir itself can't be removed
            broadcastLog('[Reset] ⚠️  Cannot remove mount point — cleaning contents...\n');
            execSync(`find "${TARGET_DIR}" -mindepth 1 -delete 2>/dev/null || true`, {
              timeout: 30_000, stdio: 'pipe',
            });
          }
        } else {
          throw rmErr;
        }
      }
      broadcastLog('[Reset] ✅ Target directory cleaned\n');
    }

    // Only release import history after the target was actually emptied.
    if (fs.existsSync(TARGET_DIR) && fs.readdirSync(TARGET_DIR).length)
      throw new Error('Full reset did not empty the target directory. Fast Sync history was preserved.');
    fastSync.releaseCompletedImport();

    // 4. Remove imported seed files
    if (fs.existsSync(SEED_DIR)) {
      broadcastLog('[Reset] Removing imported seed files...\n');
      fs.rmSync(SEED_DIR, { recursive: true, force: true });
      broadcastLog('[Reset] ✅ Seed files removed\n');
    }

    // 5. Remove ui-meta (catapult version selection, sourceNodeUrl, etc.)
    if (fs.existsSync(UI_META_PATH)) {
      fs.unlinkSync(UI_META_PATH);
      broadcastLog('[Reset] ✅ UI metadata removed\n');
    }

    // 6. Remove custom-preset.yml
    if (fs.existsSync(PRESET_PATH)) {
      fs.unlinkSync(PRESET_PATH);
      broadcastLog('[Reset] ✅ custom-preset.yml removed\n');
    }

    // 7. Disconnect from docker network if connected
    try {
      execSync('docker network disconnect docker_default symbol-manager 2>/dev/null || true', { stdio: 'pipe' });
    } catch { /* ignore */ }

    // Reset internal state
    networkStatus.state = 'stopped';
    networkStatus.lastCommand = 'fullReset';
    networkStatus.lastCommandTime = new Date().toISOString();
    networkStatus.pid = null;
    broadcastStatus();

    broadcastLog('[System] ✅ Full reset complete — ready for fresh setup\n');
    broadcastLog('[System] ====================================\n\n');

    res.json({ success: true, message: 'Full reset complete.' });
  } catch (err: any) {
    broadcastLog(`[Error] Full reset failed: ${err.message}\n`);
    networkStatus.state = 'error';
    broadcastStatus();
    res.status(500).json({ error: err.message });
  }
});

// Kill active process (emergency stop)
app.post('/api/commands/kill', async (_req, res) => {
  try {
    if (activeProcess && !activeProcess.killed) {
      activeProcess.kill('SIGKILL');
      broadcastLog('[System] Active process killed.\n');
      networkStatus.state = 'stopped';
      broadcastStatus();
      res.json({ success: true, message: 'Process killed.' });
    } else {
      res.json({ success: false, message: 'No active process to kill.' });
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// =============================================================================
// Clear stale lock files + MongoDB
// =============================================================================

// Clears *.lock files in nodes/*/data/ and optionally databases/.
// The node containers must be stopped first (or this endpoint will
// stop them automatically via compose down before deleting).
app.post('/api/commands/clearLocks', async (_req, res) => {
  try {
    broadcastLog('\n[Cleanup] ========== Clear Locks ==========\n');
    const { execSync: execSyncCL } = require('child_process');

    // Stage 1: docker compose down (runs inside symbol-manager → inner Docker daemon)
    const composePath = path.join(TARGET_DIR, 'docker', 'docker-compose.yml');
    if (fs.existsSync(composePath)) {
      broadcastLog('[Cleanup] Stopping node containers via compose down...\n');
      try {
        const out = execSyncCL(
          `docker compose -f "${composePath}" down --remove-orphans 2>&1 || true`,
          { timeout: 90_000, stdio: 'pipe' },
        ).toString().trim();
        if (out) broadcastLog(`[Cleanup] compose down: ${out.slice(0, 300)}\n`);
        broadcastLog('[Cleanup] compose down complete.\n');
      } catch (e: any) {
        broadcastLog(`[Cleanup] compose down failed: ${e.message}\n`);
      }
    } else {
      broadcastLog('[Cleanup] compose file not found, skipping compose down.\n');
    }

    // Stage 2: force-remove containers by known names (fallback)
    // Use `docker rm -f` instead of `docker stop` so that restart:unless-stopped
    // cannot recreate a container (and its lock files) before we delete them.
    broadcastLog('[Cleanup] Force-removing known containers...\n');
    for (const cname of ['api-node-0', 'api-node-0-broker', 'node', 'broker', 'rest-gateway', 'db']) {
      try {
        const out = execSyncCL(`docker rm -f ${cname} 2>&1 || true`, { timeout: 30_000, stdio: 'pipe' }).toString().trim();
        broadcastLog(`[Cleanup] docker rm -f ${cname}: ${out || 'ok'}\n`);
      } catch (e: any) {
        broadcastLog(`[Cleanup] docker rm -f ${cname}: ${e.message}\n`);
      }
    }

    const damage = diagnoseCrashDamage(TARGET_DIR);
    if (damage.verdict === 'reset-required') {
      return res.status(409).json({ error: 'Data damage requires local recovery, not lock removal.', diagnosis: damage });
    }

    // Delete *.lock files with post-deletion verification
    let lockCount = 0;
    let lockFailed = 0;
    const nodesDir = path.join(TARGET_DIR, 'nodes');
    if (fs.existsSync(nodesDir)) {
      for (const nodeName of fs.readdirSync(nodesDir)) {
        const dataDir = path.join(nodesDir, nodeName, 'data');
        if (!fs.existsSync(dataDir)) continue;
        for (const file of fs.readdirSync(dataDir)) {
          if (file.endsWith('.lock')) {
            const lockPath = path.join(dataDir, file);
            try {
              fs.unlinkSync(lockPath);
              if (fs.existsSync(lockPath)) {
                lockFailed++;
                broadcastLog(`[Cleanup] ⚠️  STILL EXISTS after delete (held open?): ${nodeName}/data/${file}\n`);
              } else {
                lockCount++;
                broadcastLog(`[Cleanup] ✅ Removed lock: ${nodeName}/data/${file}\n`);
              }
            } catch (e: any) {
              lockFailed++;
              broadcastLog(`[Cleanup] ❌ Cannot delete ${nodeName}/data/${file}: ${e.message}\n`);
            }
          }
        }
      }
    }

    // NOTE: Do NOT clear databases/ here.
    // catapult.recovery crashes with SIGABRT when it sees an empty MongoDB
    // alongside existing block files (nodes/*/data/00000/ etc.).
    // That SIGABRT leaves recovery.lock behind → next start fails with lock
    // conflict again.  databases/ is only safe to remove as part of a Full
    // Reset (which also wipes block files), never in isolation.

    if (lockFailed > 0) {
      broadcastLog(`[Cleanup] ⚠️  ${lockFailed} lock file(s) could NOT be deleted.\n`);
      broadcastLog('[Cleanup] A process may still be holding the file open. Check container status above.\n');
    } else {
      broadcastLog(`[Cleanup] ✅ Done. Removed ${lockCount} lock file(s).\n`);
      broadcastLog('[Cleanup] ▶ You can now Start the node.\n');
    }

    networkStatus.state = 'stopped';
    broadcastStatus();
    res.json({ success: true, locksRemoved: lockCount, locksFailed: lockFailed });
  } catch (err: any) {
    broadcastLog(`[Cleanup] ❌ clearLocks failed: ${err.message}\n`);
    res.status(500).json({ error: err.message });
  }
});

// =============================================================================
// Crash diagnosis & auto-recovery (unexpected shutdown / power loss)
// =============================================================================
//
// A hard power-off (Windows Update reboot, WSL2 kill, blue screen) leaves a
// characteristic damage pattern: the filesystem journal replays metadata only,
// so every file catapult was writing at the moment of the crash survives as a
// 0-byte file.  Three kinds matter:
//
//   1. 0-byte block files (data/00000/NNNNN.dat/.stmt) at/below the height in
//      index.dat → catapult dies with "couldn't read from file".
//   2. 0-byte state snapshot files (data/state/*.dat).  With RocksDB cache
//      mode (enableCacheDatabaseStorage=true) catapult CANNOT rebuild state
//      from block storage — it aborts with "cache height (1) is inconsistent
//      with storage height (N)".  catapult.recovery does not rebuild it either.
//   3. Stale server.lock / recovery.lock files.
//
// (1)+(2) are unrepairable in place.  The only reliable fix is to reset data
// back to the nemesis seed — preserving certs, voting key trees and voting
// status — and let the node resync from a peer.  That is only SAFE when a
// peer actually holds the chain (join node); on a network-origin node it
// would discard the only copy, so it requires an explicit force.

interface CrashDiagnosis {
  verdict: 'clean' | 'locks-only' | 'reset-required';
  staleLocks: string[];          // *.lock files (normal while running, stale when stopped)
  corruptBlockFiles: string[];   // 0-byte block files at/below chain height — fatal
  orphanBlockFiles: string[];    // 0-byte block files above chain height — safe to delete
  corruptStateFiles: string[];   // 0-byte state snapshot files — fatal
  orphanSpoolFiles: string[];    // 0-byte spool message files — safe to delete
  corruptSpoolIndexes: string[]; // 0-byte spool index files — fatal
}

const NODE_CONTAINER_NAMES = ['api-node-0', 'api-node-0-broker', 'node', 'broker', 'rest-gateway', 'db'];

function areNodeContainersRunning(): boolean {
  try {
    const out = execSync(`docker ps --format '{{.Names}}'`, { timeout: 15_000, stdio: 'pipe' }).toString();
    const running = out.split('\n').map((s) => s.trim()).filter(Boolean);
    return running.some(
      (n) => NODE_CONTAINER_NAMES.includes(n) || /api-node|peer-node|rest-gateway/.test(n),
    );
  } catch {
    return false;
  }
}

/**
 * Containers that hold node data files open (catapult server/broker).
 * db / rest-gateway do not touch nodes/&ast;/data, so a crashed api-node with
 * db still up must not block diagnosis.
 */
function areNodeDataContainersRunning(): boolean {
  try {
    const out = execSync(`docker ps --format '{{.Names}}'`, { timeout: 15_000, stdio: 'pipe' }).toString();
    const running = out.split('\n').map((s) => s.trim()).filter(Boolean);
    return running.some((n) => n === 'node' || n === 'broker' || n.endsWith('-broker') || /api-node|peer-node/.test(n));
  } catch {
    return false;
  }
}

/** Stop/remove node containers so no process holds data files open (same strategy as clearLocks). */
function stopNodeContainersForRecovery(log: (msg: string) => void): void {
  const composePath = path.join(TARGET_DIR, 'docker', 'docker-compose.yml');
  if (fs.existsSync(composePath)) {
    try {
      execSync(`docker compose -f "${composePath}" down --remove-orphans 2>&1 || true`, { timeout: 90_000, stdio: 'pipe' });
      log('[Recovery] compose down complete.\n');
    } catch (e: any) {
      log(`[Recovery] compose down failed: ${e.message}\n`);
    }
  }
  for (const cname of NODE_CONTAINER_NAMES) {
    try {
      execSync(`docker rm -f ${cname} 2>&1 || true`, { timeout: 30_000, stdio: 'pipe' });
    } catch { /* ignore */ }
  }
}

function diagnoseCrashDamage(targetDir: string): CrashDiagnosis {
  const d: CrashDiagnosis = {
    verdict: 'clean',
    staleLocks: [],
    corruptBlockFiles: [],
    orphanBlockFiles: [],
    corruptStateFiles: [],
    orphanSpoolFiles: [],
    corruptSpoolIndexes: [],
  };
  const nodesDir = path.join(targetDir, 'nodes');
  if (!fs.existsSync(nodesDir)) return d;
  const rel = (p: string) => path.relative(targetDir, p);

  for (const nodeName of fs.readdirSync(nodesDir)) {
    const dataDir = path.join(nodesDir, nodeName, 'data');
    if (!fs.existsSync(dataDir)) continue;

    for (const f of fs.readdirSync(dataDir)) {
      if (f.endsWith('.lock')) d.staleLocks.push(rel(path.join(dataDir, f)));
    }

    // Chain height from index.dat (8-byte LE)
    let chainHeight = 0n;
    try {
      chainHeight = fs.readFileSync(path.join(dataDir, 'index.dat')).readBigUInt64LE(0);
    } catch { /* no chain yet */ }

    // FileBlockStorage uses decimal groups of 10000 heights.
    for (const entry of fs.readdirSync(dataDir)) {
      if (!/^\d{5}$/.test(entry)) continue;
      const groupDir = path.join(dataDir, entry);
      if (!fs.statSync(groupDir).isDirectory()) continue;
      const groupBase = BigInt(parseInt(entry, 10)) * 10000n;
      for (const f of fs.readdirSync(groupDir)) {
        const m = f.match(/^(\d{5})\.(dat|stmt)$/);
        if (!m) continue;
        const p = path.join(groupDir, f);
        if (fs.statSync(p).size > 0) continue;
        const height = groupBase + BigInt(parseInt(m[1], 10));
        if (height <= chainHeight) d.corruptBlockFiles.push(rel(p));
        else d.orphanBlockFiles.push(rel(p));
      }
    }

    // State snapshot: written on shutdown, so it is the file most likely to be
    // zeroed by a power loss.  Also flag supplemental.dat missing while a
    // populated statedb exists (same boot failure).
    const stateDir = path.join(dataDir, 'state');
    if (fs.existsSync(stateDir)) {
      for (const f of fs.readdirSync(stateDir)) {
        if (!f.endsWith('.dat')) continue;
        const p = path.join(stateDir, f);
        if (fs.statSync(p).size === 0) d.corruptStateFiles.push(rel(p));
      }
      const statedbDir = path.join(dataDir, 'statedb');
      const hasStatedb = fs.existsSync(statedbDir) && fs.readdirSync(statedbDir).length > 0;
      const hasSupplemental = fs.existsSync(path.join(stateDir, 'supplemental.dat'));
      if (hasStatedb && !hasSupplemental && chainHeight > 1n) {
        d.corruptStateFiles.push(rel(path.join(stateDir, 'supplemental.dat')) + ' (missing)');
      }
    }

    d.corruptSpoolIndexes.push(...queueProblems(dataDir).map(problem => `${rel(dataDir)}/spool/${problem}`));

    // Spool: 0-byte message files ahead of the write index are harmless
    // orphans; a 0-byte index file means the queue itself is broken.
    const spoolDir = path.join(dataDir, 'spool');
    if (fs.existsSync(spoolDir)) {
      for (const sub of fs.readdirSync(spoolDir)) {
        const subDir = path.join(spoolDir, sub);
        if (!fs.statSync(subDir).isDirectory()) continue;
        for (const f of fs.readdirSync(subDir)) {
          const p = path.join(subDir, f);
          const st = fs.statSync(p);
          if (!st.isFile() || st.size > 0) continue;
          if (f.startsWith('index')) d.corruptSpoolIndexes.push(rel(p));
          else d.orphanSpoolFiles.push(rel(p));
        }
      }
    }
  }

  if (d.corruptBlockFiles.length || d.corruptStateFiles.length || d.corruptSpoolIndexes.length) {
    d.verdict = 'reset-required';
  } else if (d.staleLocks.length || d.orphanBlockFiles.length || d.orphanSpoolFiles.length) {
    d.verdict = 'locks-only';
  }
  return d;
}

interface ResyncSourceCheck {
  ok: boolean;
  url?: string;
  remoteHeight?: number;
  localHeight?: number;
  reason: string;
}

/**
 * A seed reset discards the local chain, so it is only safe when a peer
 * verifiably holds the chain at (at least) our height.  Join nodes record
 * their origin in .ui-meta.json → sourceNodeUrl.
 */
async function checkResyncSource(targetDir: string): Promise<ResyncSourceCheck> {
  let localHeight = 0;
  const nodesDir = path.join(targetDir, 'nodes');
  if (fs.existsSync(nodesDir)) {
    for (const nodeName of fs.readdirSync(nodesDir)) {
      try {
        const h = Number(fs.readFileSync(path.join(nodesDir, nodeName, 'data', 'index.dat')).readBigUInt64LE(0));
        if (h > localHeight) localHeight = h;
      } catch { /* ignore */ }
    }
  }

  let url = '';
  try {
    if (fs.existsSync(UI_META_PATH)) {
      url = String(parseJsonFile(UI_META_PATH).sourceNodeUrl || '');
    }
  } catch { /* ignore */ }
  if (!url) {
    return { ok: false, localHeight, reason: 'no sourceNodeUrl — this looks like a network-origin node; resetting would discard the only copy of the chain' };
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    const r = await fetch(`${url.replace(/\/+$/, '')}/chain/info`, { signal: controller.signal });
    clearTimeout(timeout);
    if (!r.ok) return { ok: false, url, localHeight, reason: `source node returned HTTP ${r.status}` };
    const info = await r.json() as { height?: string };
    const remoteHeight = Number(info?.height ?? 0);
    if (remoteHeight >= localHeight) {
      return { ok: true, url, remoteHeight, localHeight, reason: 'source node holds the chain at/above local height' };
    }
    return { ok: false, url, remoteHeight, localHeight, reason: `source node is BEHIND local chain (${remoteHeight} < ${localHeight}) — reset would lose blocks` };
  } catch (e: any) {
    return { ok: false, url, localHeight, reason: `source node unreachable: ${e.message}` };
  }
}

/** Delete stale locks and orphan 0-byte files reported by a diagnosis. */
function cleanCrashLeftovers(targetDir: string, diagnosis: CrashDiagnosis, log: (msg: string) => void): void {
  for (const relPath of [...diagnosis.staleLocks, ...diagnosis.orphanBlockFiles, ...diagnosis.orphanSpoolFiles]) {
    try {
      fs.unlinkSync(path.join(targetDir, relPath));
      log(`[Recovery] Removed leftover: ${relPath}\n`);
    } catch (e: any) {
      log(`[Recovery] ⚠️ Could not remove ${relPath}: ${e.message}\n`);
    }
  }
}

/**
 * Reset every node's data dir back to its nemesis seed, preserving files
 * that cannot be regenerated: voting key trees in use (data/voting), voting
 * status (double-vote protection) and the transfer-message reader index.
 * certs/ and votingkeys/ live outside data/ and are untouched.
 * MongoDB is wiped together with the block storage (they must never diverge:
 * an empty Mongo next to old block files makes catapult.recovery SIGABRT,
 * and a Mongo ahead of the chain makes the broker die on duplicate keys).
 * The damaged data is moved (not deleted) into crash-backups/<timestamp>/.
 */
async function performCrashRecovery(targetDir: string, log: (msg: string) => void): Promise<{ backupDir: string; nodes: string[] }> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupRoot = path.join(targetDir, 'crash-backups', stamp);
  const recovered: string[] = [];
  const nodesDir = path.join(targetDir, 'nodes');

  for (const nodeName of fs.readdirSync(nodesDir)) {
    const nodeDir = path.join(nodesDir, nodeName);
    const dataDir = path.join(nodeDir, 'data');
    if (!fs.existsSync(dataDir)) continue;

    let seedDir = path.join(nodeDir, 'seed');
    if (!fs.existsSync(seedDir)) seedDir = path.join(targetDir, 'nemesis', 'seed');
    if (!fs.existsSync(seedDir)) {
      throw new Error(`No nemesis seed found for node "${nodeName}" — cannot rebuild block storage. Use Reset Data or re-join the network instead.`);
    }

    const nodeBackup = path.join(backupRoot, nodeName);
    fs.mkdirSync(nodeBackup, { recursive: true });
    fs.renameSync(dataDir, path.join(nodeBackup, 'data'));
    log(`[Recovery] ${nodeName}: damaged data moved to ${path.relative(targetDir, nodeBackup)}/data\n`);

    fs.mkdirSync(dataDir, { recursive: true });
    fs.cpSync(seedDir, dataDir, { recursive: true });
    log(`[Recovery] ${nodeName}: block storage reset to nemesis seed\n`);

    for (const keep of ['voting', 'voting_status.dat', 'transfer_message']) {
      const src = path.join(nodeBackup, 'data', keep);
      if (!fs.existsSync(src)) continue;
      fs.cpSync(src, path.join(dataDir, keep), { recursive: true });
      log(`[Recovery] ${nodeName}: preserved ${keep}\n`);
    }
    recovered.push(nodeName);
  }

  const dbDir = path.join(targetDir, 'databases', 'db');
  if (fs.existsSync(dbDir)) {
    fs.renameSync(dbDir, path.join(backupRoot, 'mongo-db'));
    fs.mkdirSync(dbDir, { recursive: true });
    fs.chmodSync(dbDir, 0o777);
    log('[Recovery] MongoDB data cleared — the broker rebuilds it during resync\n');
  }

  // Keep only the 3 most recent crash backups
  try {
    const backupsRoot = path.join(targetDir, 'crash-backups');
    const entries = fs.readdirSync(backupsRoot).sort();
    for (const old of entries.slice(0, Math.max(0, entries.length - 3))) {
      fs.rmSync(path.join(backupsRoot, old), { recursive: true, force: true });
      log(`[Recovery] Pruned old crash backup: ${old}\n`);
    }
  } catch { /* ignore */ }

  return { backupDir: backupRoot, nodes: recovered };
}

// Read-only diagnosis (used by the UI before asking for confirmation)
app.post('/api/commands/crashDiagnose', async (_req, res) => {
  try {
    if (areNodeDataContainersRunning()) {
      return res.json({ running: true, verdict: 'clean' });
    }
    const diagnosis = diagnoseCrashDamage(TARGET_DIR);
    const resyncSource = diagnosis.verdict === 'reset-required' ? await checkResyncSource(TARGET_DIR) : null;
    res.json({ running: false, ...diagnosis, resyncSource });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Perform the recovery.  body:
//   force     — required for a seed reset when no verified resync source is
//               available (network-origin node).
//   resetData — escalate to a seed reset even when the file-level diagnosis
//               finds nothing.  Needed for corruption that file sizes cannot
//               reveal (e.g. a poisoned RocksDB statedb that segfaults
//               catapult on boot — observed 2026-07-04).
app.post('/api/commands/crashRecovery', async (req, res) => {
  try {
    const { force, resetData } = (req.body ?? {}) as { force?: boolean; resetData?: boolean };
    if (!resetData) {
      if (backupFiles.busy || pendingMutations > 1 || activeProcess || isStartSequenceInFlight) {
        return res.status(409).json({ error: 'Another operation is in progress.' });
      }
      return res.status(202).json({ success: true, action: 'rebuild', job: localRecovery.start() });
    }
    broadcastLog('\n[Recovery] ========== Crash Auto-Recovery ==========\n');

    stopNodeContainersForRecovery(broadcastLog);
    const diagnosis = diagnoseCrashDamage(TARGET_DIR);
    const verdict = resetData && diagnosis.verdict !== 'reset-required' ? 'reset-required' : diagnosis.verdict;
    if (verdict !== diagnosis.verdict) {
      broadcastLog('[Recovery] Explicit data reset requested — escalating to seed reset.\n');
    }

    if (verdict === 'clean') {
      broadcastLog('[Recovery] ✅ No crash damage found.\n');
      networkStatus.state = 'stopped';
      broadcastStatus();
      return res.json({ success: true, action: 'none', diagnosis });
    }

    cleanCrashLeftovers(TARGET_DIR, diagnosis, broadcastLog);

    if (verdict === 'locks-only') {
      broadcastLog('[Recovery] ✅ Stale locks / orphan files cleaned. Data is intact — you can Start the node.\n');
      networkStatus.state = 'stopped';
      broadcastStatus();
      return res.json({ success: true, action: 'cleaned', diagnosis });
    }

    // reset-required
    for (const f of [...diagnosis.corruptBlockFiles, ...diagnosis.corruptStateFiles, ...diagnosis.corruptSpoolIndexes].slice(0, 10)) {
      broadcastLog(`[Recovery] Damaged: ${f}\n`);
    }
    const resyncSource = await checkResyncSource(TARGET_DIR);
    if (!resyncSource.ok && !force) {
      broadcastLog(`[Recovery] ❌ Seed reset blocked: ${resyncSource.reason}\n`);
      return res.status(409).json({
        error: `Auto-recovery requires a seed reset, but it is not verifiably safe: ${resyncSource.reason}`,
        needsForce: true,
        diagnosis,
        resyncSource,
      });
    }
    if (resyncSource.ok) {
      broadcastLog(`[Recovery] Resync source verified: ${resyncSource.url} (height ${resyncSource.remoteHeight})\n`);
    } else {
      broadcastLog(`[Recovery] ⚠️ Proceeding WITHOUT a verified resync source (force): ${resyncSource.reason}\n`);
    }

    const result = await performCrashRecovery(TARGET_DIR, broadcastLog);
    broadcastLog(`[Recovery] ✅ Recovery complete (backup: ${path.relative(TARGET_DIR, result.backupDir)}).\n`);
    broadcastLog('[Recovery] ▶ Start the node — it will resync from the network.\n');
    networkStatus.state = 'stopped';
    networkStatus.lastCommand = 'crashRecovery';
    networkStatus.lastCommandTime = new Date().toISOString();
    broadcastStatus();
    res.json({ success: true, action: 'reset', backupDir: result.backupDir, nodes: result.nodes, diagnosis, resyncSource });
  } catch (err: any) {
    broadcastLog(`[Recovery] ❌ Crash recovery failed: ${err.message}\n`);
    networkStatus.state = 'error';
    broadcastStatus();
    res.status(500).json({ error: err.message });
  }
});

// =============================================================================
// Inflation presets
//
// The inflation schedule is the one piece of network configuration that REST
// does NOT expose via /network/properties, so a joining node silently falls
// back to zero inflation and diverges from the network at the first height
// that pays a block reward.  The schedules are read from the symbol-bootstrap
// package that ships in this image rather than hardcoded, so they stay in sync
// when the bundled bootstrap version changes.
// =============================================================================

interface InflationEntry { startHeight: number; amount: string }

function resolveBootstrapPresetsDirs(): string[] {
  const dirs: string[] = [];
  const add = (dir: string) => {
    if (fs.existsSync(dir) && !dirs.includes(dir)) dirs.push(dir);
  };

  // The installed package is what runBootstrapCommand() executes, so its presets
  // are the ones that match the network this launcher builds. Reading any other
  // copy would hand the Config screen an inflation or finalization schedule from
  // a different symbol-bootstrap, and a joining node that takes the wrong
  // inflation schedule diverges at the first height that pays a block reward.
  add(path.join(resolveBootstrapRoot(), 'presets'));

  // Fallbacks for images built before the switch to a fixed install path.
  add('/usr/local/lib/node_modules/symbol-bootstrap/presets');
  try {
    const npxCacheDir = path.join(process.env.HOME || '/root', '.npm', '_npx');
    if (fs.existsSync(npxCacheDir)) {
      for (const sub of fs.readdirSync(npxCacheDir)) {
        add(path.join(npxCacheDir, sub, 'node_modules', 'symbol-bootstrap', 'presets'));
      }
    }
  } catch { /* the entries above are enough */ }

  return dirs;
}

/** Parse an `inflation:` map (`starting-at-height-N: amount`) into sorted entries. */
function inflationMapToEntries(map: unknown): InflationEntry[] {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return [];
  return Object.entries(map as Record<string, unknown>)
    .map(([key, value]) => {
      const m = key.match(/starting-at-height-(\d+)/);
      return m ? { startHeight: Number(m[1]), amount: String(value) } : null;
    })
    .filter((e): e is InflationEntry => e !== null)
    .sort((a, b) => a.startHeight - b.startHeight);
}

function readInflationFromBootstrapPreset(presetName: string): InflationEntry[] {
  for (const dir of resolveBootstrapPresetsDirs()) {
    const file = path.join(dir, presetName, 'network.yml');
    if (!fs.existsSync(file)) continue;
    try {
      const doc = yaml.load(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
      const entries = inflationMapToEntries(doc?.inflation);
      if (entries.length > 0) return entries;
    } catch { /* try the next candidate directory */ }
  }
  return [];
}

/** testnet and mainnet ship byte-identical curves, so the pair is exposed once. */
function getInflationPresets(): { id: string; label: string; entries: InflationEntry[] }[] {
  const presets: { id: string; label: string; entries: InflationEntry[] }[] = [];
  const zero = readInflationFromBootstrapPreset('bootstrap');
  if (zero.length > 0) {
    presets.push({ id: 'zero', label: 'Zero inflation (bootstrap preset)', entries: zero });
  }
  const symbol = readInflationFromBootstrapPreset('testnet');
  if (symbol.length > 0) {
    presets.push({ id: 'symbol', label: 'Symbol standard curve (testnet / mainnet)', entries: symbol });
  }
  return presets;
}

app.get('/api/inflation-presets', (_req, res) => {
  try {
    res.json({ presets: getInflationPresets() });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// =============================================================================
// Finalization presets
//
// config-finalization.properties is the other file whose consensus-relevant
// values never appear in /network/properties.  Unlike inflation there is no
// on-chain artefact to detect them from, so the schedules are offered for
// selection (or import) instead.  Values are read from the bundled
// symbol-bootstrap presets: shared.yml holds the defaults, and each network
// preset overlays its own (mainnet, notably, uses treasuryReissuanceEpoch 481).
// =============================================================================

interface FinalizationSettings {
  finalizationSize: number;
  finalizationThreshold: number;
  maxHashesPerPoint: number;
  prevoteBlocksMultiple: number;
  treasuryReissuanceEpoch: number;
  treasuryReissuanceEpochIneligibleVoterAddresses: string[];
}

const FINALIZATION_NUMERIC_KEYS = [
  'finalizationSize', 'finalizationThreshold',
  'maxHashesPerPoint', 'prevoteBlocksMultiple', 'treasuryReissuanceEpoch',
] as const;

function readFinalizationFromBootstrapPreset(presetName: string): FinalizationSettings | null {
  for (const dir of resolveBootstrapPresetsDirs()) {
    const sharedFile = path.join(dir, 'shared.yml');
    const networkFile = path.join(dir, presetName, 'network.yml');
    if (!fs.existsSync(sharedFile) || !fs.existsSync(networkFile)) continue;
    try {
      // shared.yml carries the defaults; the network preset overrides them.
      const shared = yaml.load(fs.readFileSync(sharedFile, 'utf-8')) as Record<string, unknown>;
      const network = yaml.load(fs.readFileSync(networkFile, 'utf-8')) as Record<string, unknown>;
      const pick = (key: string): unknown =>
        network?.[key] !== undefined ? network[key] : shared?.[key];

      const settings = {
        treasuryReissuanceEpochIneligibleVoterAddresses:
          (pick('treasuryReissuanceEpochIneligibleVoterAddresses') as unknown[] | undefined ?? []).map(String),
      } as FinalizationSettings;
      let complete = true;
      for (const key of FINALIZATION_NUMERIC_KEYS) {
        const value = pick(key);
        if (value === undefined) { complete = false; break; }
        settings[key] = Number(value);
      }
      if (complete) return settings;
    } catch { /* try the next candidate directory */ }
  }
  return null;
}

function getFinalizationPresets(): { id: string; label: string; settings: FinalizationSettings }[] {
  const wanted: { id: string; label: string }[] = [
    { id: 'bootstrap', label: 'bootstrap / testnet defaults' },
    { id: 'mainnet', label: 'mainnet (treasury reissuance epoch 481)' },
  ];
  const presets: { id: string; label: string; settings: FinalizationSettings }[] = [];
  for (const { id, label } of wanted) {
    const settings = readFinalizationFromBootstrapPreset(id);
    if (settings) presets.push({ id, label, settings });
  }
  return presets;
}

app.get('/api/finalization-presets', (_req, res) => {
  try {
    res.json({ presets: getFinalizationPresets() });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** Effective per-block inflation at `height` for a schedule. */
function expectedInflationAt(entries: InflationEntry[], height: number): number {
  let amount = 0;
  for (const entry of entries) {
    if (height < entry.startHeight) break;
    amount = Number(entry.amount);
  }
  return amount;
}

/**
 * Read the inflation receipt (type 0x5143) amount at a height.
 * Returns 0 when the block carries no inflation receipt, null when unreachable.
 */
async function probeInflationAt(base: string, height: number): Promise<number | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    const r = await fetch(`${base}/statements/transaction?height=${height}&pageSize=50`, { signal: controller.signal });
    clearTimeout(timer);
    if (!r.ok) return null;
    const body = await r.json() as { data?: { statement?: { receipts?: { type?: number; amount?: string }[] } }[] };
    const statements = body?.data ?? [];
    // Every block carries at least one receipt statement — the harvest-fee
    // receipt (0x2143), present with amount 0 even when nothing is paid out.
    // So an empty response means the height is not served (pruned / unindexed),
    // NOT "no inflation".  Reporting 0 here would let an inflating chain be
    // misidentified as zero-inflation, which is the exact failure this detection
    // exists to prevent — so report "unknown" and let the caller give up.
    if (statements.length === 0) return null;
    for (const s of statements) {
      for (const receipt of s?.statement?.receipts ?? []) {
        if (Number(receipt?.type) === 0x5143) return Number(receipt.amount ?? 0);
      }
    }
    return 0;
  } catch {
    return null;
  }
}

/**
 * Identify which bundled schedule a running network uses, by sampling the
 * inflation receipts around each candidate step boundary.
 *
 * Matching (rather than reconstructing) matters: receipts only reveal steps
 * below the current chain height, so a reconstructed schedule would stall the
 * node again at the next future step.  A matched preset carries the whole curve.
 */
async function detectInflationPreset(
  base: string,
  chainHeight: number,
): Promise<{ id: string; label: string; entries: InflationEntry[] } | null> {
  const presets = getInflationPresets();
  if (presets.length === 0 || chainHeight < 2) return null;

  // Probe each step boundary that the chain has already passed, plus the block
  // before it — that pair is what discriminates one schedule from another.
  const heights = new Set<number>();
  for (const preset of presets) {
    for (const entry of preset.entries) {
      if (entry.startHeight > chainHeight) break;
      if (entry.startHeight >= 1) heights.add(entry.startHeight);
      if (entry.startHeight - 1 >= 1) heights.add(entry.startHeight - 1);
    }
  }
  heights.add(Math.max(1, chainHeight - 1));
  // Early boundaries discriminate the most; cap the probe count.
  const probeHeights = [...heights].sort((a, b) => a - b).slice(0, 12);

  const samples: { height: number; amount: number }[] = [];
  for (const height of probeHeights) {
    const amount = await probeInflationAt(base, height);
    if (amount === null) return null;   // source unreachable — do not guess
    samples.push({ height, amount });
  }

  const matches = presets.filter((preset) =>
    samples.every((s) => expectedInflationAt(preset.entries, s.height) === s.amount));

  // Ambiguous (or no) match means we cannot safely pick one.
  return matches.length === 1 ? matches[0] : null;
}

// =============================================================================
// Beacon — produce a signed, verifiable statement about this node
//
// BNL is only the producer: it gathers what the running node reports, proves
// the transport key belongs to that node, and hands everything to
// @nftdrive/beacon-sdk (pinned to v1.0.0). Sending Beacons anywhere, writing
// them on-chain and third-party verification are not part of this.
// =============================================================================

/** Endpoint values an operator may override before signing. */
function readEndpointOverrides(body: unknown): Partial<BeaconEndpoints> {
  const src = (body ?? {}) as Record<string, unknown>;
  const out: Partial<BeaconEndpoints> = {};
  if (typeof src.p2pHost === 'string' && src.p2pHost.trim()) out.p2pHost = src.p2pHost.trim();
  if (typeof src.apiHost === 'string' && src.apiHost.trim()) out.apiHost = src.apiHost.trim();
  const p2pPort = Number(src.p2pPort);
  if (Number.isInteger(p2pPort) && p2pPort > 0) out.p2pPort = p2pPort;
  const apiPort = Number(src.apiPort);
  if (Number.isInteger(apiPort) && apiPort > 0) out.apiPort = apiPort;
  if (src.apiScheme === 'http' || src.apiScheme === 'https') out.apiScheme = src.apiScheme;
  return out;
}

function beaconPaths() {
  return { targetDir: TARGET_DIR, presetPath: PRESET_PATH, uiMetaPath: UI_META_PATH };
}

function beaconRestUrl(): string {
  return `http://${NODE_REST_HOST}:${NODE_REST_PORT}`;
}

/** Container that publishes the P2P port; names differ by preset. */
function beaconP2pContainer(): string {
  for (const name of ['api-node-0', 'node', 'peer-node-0']) {
    try {
      const out = execSync(`docker ps --filter "name=^${name}$" --format "{{.Names}}"`, {
        timeout: 8_000, stdio: 'pipe',
      }).toString().trim();
      if (out === name) return name;
    } catch { /* try the next candidate */ }
  }
  return 'api-node-0';
}

function beaconErrorResponse(res: express.Response, err: unknown): void {
  if (err instanceof BeaconProducerError) {
    // Internal code and user-facing message are separate so the UI can branch
    // on the code without parsing Japanese prose.
    res.status(400).json(err.toJSON());
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  res.status(500).json({ code: 'INTERNAL_ERROR', message });
}

/**
 * Collect everything a Beacon would contain, without touching any key.
 * Safe to call repeatedly while the operator adjusts the endpoints.
 */
app.post('/api/beacon/preview', async (req, res) => {
  try {
    if (!areNodeContainersRunning()) {
      return res.status(400).json({
        code: 'NODE_NOT_RUNNING',
        message: 'ノードが起動していません。Beacon はノードの稼働中にのみ生成できます。',
      });
    }
    const { nodeName } = (req.body ?? {}) as { nodeName?: string };
    const preview = await collectBeaconPreview(beaconPaths(), {
      nodeName,
      restUrl: beaconRestUrl(),
      p2pContainer: beaconP2pContainer(),
      apiContainer: 'rest-gateway',
      overrides: readEndpointOverrides(req.body),
    });
    res.json(preview);
  } catch (err) {
    beaconErrorResponse(res, err);
  }
});

/**
 * Sign and return the Beacon File.
 *
 * The file is returned rather than written server-side so the operator chooses
 * where it lands; BNL is a web UI, so that is a browser download.
 */
app.post('/api/beacon/generate', async (req, res) => {
  try {
    const { password, nodeName } = (req.body ?? {}) as { password?: string; nodeName?: string };
    if (!password) {
      return res.status(400).json({
        code: 'TRANSPORT_KEY_UNAVAILABLE',
        message: 'ネットワークパスワードが必要です（transport 秘密鍵の復号に使用します）。',
      });
    }
    if (!areNodeContainersRunning()) {
      return res.status(400).json({
        code: 'NODE_NOT_RUNNING',
        message: 'ノードが起動していません。Beacon はノードの稼働中にのみ生成できます。',
      });
    }

    // Re-collected here rather than trusting a preview round-tripped through
    // the client: the block state must be read at signing time, and the key
    // cross-checks must run against the node as it is right now.
    const preview = await collectBeaconPreview(beaconPaths(), {
      nodeName,
      restUrl: beaconRestUrl(),
      p2pContainer: beaconP2pContainer(),
      apiContainer: 'rest-gateway',
      overrides: readEndpointOverrides(req.body),
    });

    const beacon = await generateBeacon(beaconPaths(), preview, password, { nodeName });
    broadcastLog(
      `[Beacon] ✅ ${beacon.fileName} を生成しました (payload ${beacon.payloadByteLength} bytes, height ${preview.block.height})\n`,
    );
    res.json({
      fileName: beacon.fileName,
      json: beacon.json,
      payloadHash: beacon.payloadHash,
      signature: beacon.signature,
      payloadByteLength: beacon.payloadByteLength,
      preview,
    });
  } catch (err) {
    if (err instanceof BeaconProducerError) {
      broadcastLog(`[Beacon] ❌ ${err.code}: ${err.message}\n`);
    }
    beaconErrorResponse(res, err);
  }
});

// =============================================================================
// Join Network — fetch network properties from a remote node
// =============================================================================

app.post('/api/network/fetch', async (req, res) => {
  const { nodeUrl } = req.body as { nodeUrl: string };
  if (!nodeUrl) {
    return res.status(400).json({ error: 'nodeUrl is required.' });
  }

  // Normalise: strip trailing slash
  const base = nodeUrl.replace(/\/+$/, '');

  const fetchJson = async (urlPath: string) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const r = await fetch(`${base}${urlPath}`, { signal: controller.signal });
      if (!r.ok) throw new Error(`HTTP ${r.status} from ${urlPath}`);
      return r.json();
    } finally {
      clearTimeout(timeout);
    }
  };

  try {
    broadcastLog(`[JoinNetwork] Fetching from ${base} ...\n`);

    // Parallel fetch: network/properties, node/info, node/peers, network/fees/transaction
    const [networkProps, nodeInfo, peers, txFees, chainInfo] = await Promise.all([
      fetchJson('/network/properties'),
      fetchJson('/node/info'),
      fetchJson('/node/peers').catch(() => []),
      fetchJson('/network/fees/transaction').catch(() => ({})),
      fetchJson('/chain/info').catch(() => ({})),
    ]);

    broadcastLog(`[JoinNetwork] network/properties ✓\n`);
    broadcastLog(`[JoinNetwork] node/info ✓  (network: ${nodeInfo.networkIdentifier})\n`);
    broadcastLog(`[JoinNetwork] node/peers ✓  (${Array.isArray(peers) ? peers.length : 0} peers)\n`);
    const minFee = txFees?.minFeeMultiplier ?? null;
    if (minFee !== null) broadcastLog(`[JoinNetwork] network/fees/transaction ✓  (minFeeMultiplier: ${minFee})\n`);

    // Fetch mosaic details for currency and harvesting mosaics.
    // Used by the frontend to populate nemesisMosaics with correct
    // supply / divisibility / flags instead of bootstrap defaults.
    const cleanMosaicId = (id: unknown): string | null => {
      if (!id) return null;
      const s = String(id).replace(/0x/gi, '').replace(/'/g, '').toUpperCase();
      return /^[0-9A-F]{16}$/.test(s) ? s : null;
    };
    const npChain = (networkProps as any)?.chain ?? {};
    const currId = cleanMosaicId(npChain.currencyMosaicId);
    const harvId = cleanMosaicId(npChain.harvestingMosaicId);
    const mosaicIds = [...new Set([currId, harvId].filter((id): id is string => id !== null))];

    let mosaicInfo: Record<string, unknown>[] = [];
    let mosaicNames: { mosaicId: string; names: string[] }[] = [];
    if (mosaicIds.length > 0) {
      try {
        const ctrl = new AbortController();
        const t2 = setTimeout(() => ctrl.abort(), 10000);
        const [mosaicRes, namesRes] = await Promise.all([
          fetch(`${base}/mosaics`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mosaicIds }),
            signal: ctrl.signal,
          }),
          fetch(`${base}/namespaces/mosaic/names`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mosaicIds }),
            signal: ctrl.signal,
          }).catch(() => null),
        ]);
        clearTimeout(t2);
        if (mosaicRes.ok) {
          mosaicInfo = await mosaicRes.json();
          broadcastLog(`[JoinNetwork] /mosaics ✓  (${mosaicInfo.length} mosaic entries)\n`);
        }
        if (namesRes?.ok) {
          const raw = await namesRes.json();
          // REST returns { mosaicNames: [...] } or directly an array
          mosaicNames = Array.isArray(raw) ? raw : (raw?.mosaicNames ?? []);
          broadcastLog(`[JoinNetwork] /mosaics/names ✓  (${mosaicNames.length} aliases)\n`);
        }
      } catch {
        broadcastLog(`[JoinNetwork] /mosaics fetch skipped (non-critical)\n`);
      }
    }

    // Inflation is absent from /network/properties, so identify the schedule
    // from the chain's own inflation receipts.  Non-fatal: on no/ambiguous
    // match the user picks a preset (or imports a file) in Configuration.
    let detectedInflation: { id: string; label: string; entries: InflationEntry[] } | null = null;
    const sourceHeight = Number((chainInfo as { height?: string })?.height ?? 0);
    if (sourceHeight > 1) {
      try {
        detectedInflation = await detectInflationPreset(base, sourceHeight);
        if (detectedInflation) {
          broadcastLog(`[JoinNetwork] inflation ✓  matched "${detectedInflation.label}" (${detectedInflation.entries.length} entries)\n`);
        } else {
          broadcastLog('[JoinNetwork] ⚠️  inflation schedule could not be identified — set it manually in Configuration → Inflation before starting\n');
        }
      } catch {
        broadcastLog('[JoinNetwork] ⚠️  inflation detection failed (non-fatal)\n');
      }
    }

    res.json({
      success: true,
      networkProperties: networkProps,
      nodeInfo,
      peers: Array.isArray(peers) ? peers : [],
      minFeeMultiplier: minFee,
      mosaicInfo,
      mosaicNames,
      detectedInflation,
    });
  } catch (err: any) {
    broadcastLog(`[JoinNetwork] Error: ${err.message}\n`);
    res.status(502).json({
      error: `Failed to fetch from node: ${err.message}`,
    });
  }
});

// =============================================================================
// Publish Network (Cloudflare)
// =============================================================================

// Publishing is under development. The handlers below only create CNAME
// records pointing at "localhost" (nothing becomes reachable), never create a
// tunnel, and unpublish deletes every record whose name merely contains the
// subdomain. Refuse both actions so the Cloudflare zone is never modified.
const PUBLISH_IMPLEMENTED = false;
const PUBLISH_NOT_IMPLEMENTED_MESSAGE =
  'Cloudflare publishing is under development and currently disabled. Set up a Cloudflare Tunnel manually instead.';

const PUBLISH_CONFIG_FILE = path.join(process.env.HOME || '/root', '.symbol-publish-config.json');
let publishConfig: Record<string, unknown> = {};

// Load publish config on startup
try {
  if (fs.existsSync(PUBLISH_CONFIG_FILE)) {
    publishConfig = JSON.parse(fs.readFileSync(PUBLISH_CONFIG_FILE, 'utf8'));
  }
} catch {
  /* ignore */
}

function savePublishConfig() {
  try {
    fs.writeFileSync(PUBLISH_CONFIG_FILE, JSON.stringify(publishConfig, null, 2));
  } catch (err) {
    console.error('Failed to save publish config:', err);
  }
}

app.get('/api/publish/config', (_req, res) => {
  res.json({
    cloudflareToken: (publishConfig.cloudflareToken as string) || '',
    cloudflareZoneId: (publishConfig.cloudflareZoneId as string) || '',
    cloudflareAccountId: (publishConfig.cloudflareAccountId as string) || '',
    publish3000: (publishConfig.publish3000 as boolean) ?? true,
    publish7900: (publishConfig.publish7900 as boolean) ?? true,
    subdomain: (publishConfig.subdomain as string) || 'symbol-network',
  });
});

app.post('/api/publish/config', (req, res) => {
  const { cloudflareToken, cloudflareZoneId, cloudflareAccountId, publish3000, publish7900, subdomain } = req.body;
  publishConfig = {
    cloudflareToken,
    cloudflareZoneId,
    cloudflareAccountId,
    publish3000,
    publish7900,
    subdomain,
  };
  savePublishConfig();
  res.json({ success: true });
});

app.get('/api/publish/status', async (_req, res) => {
  try {
    const token = publishConfig.cloudflareToken as string;
    const zoneId = publishConfig.cloudflareZoneId as string;

    if (!token || !zoneId) {
      return res.json({
        isPublished: false,
        port3000: {
          name: 'Symbol Node REST Gateway',
          description: 'REST API サーバー（ポート 3000）',
          isPublished: false,
        },
        port7900: {
          name: 'Symbol Node Websocket',
          description: 'Websocket サーバー（ポート 7900）',
          isPublished: false,
        },
      });
    }

    // Cloudflare API で DNS レコード確認
    const cf = await fetch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    const data = (await cf.json()) as { result?: Array<{ name: string; content: string }> };
    const records = data.result || [];

    const subdomain = publishConfig.subdomain as string || 'symbol-network';
    const port3000Record = records.find((r) => r.name?.includes(`${subdomain}-3000`));
    const port7900Record = records.find((r) => r.name?.includes(`${subdomain}-7900`));

    res.json({
      isPublished: !!(port3000Record || port7900Record),
      lastPublishedAt: publishConfig.lastPublishedAt,
      port3000: {
        name: 'Symbol Node REST Gateway',
        description: 'REST API サーバー（ポート 3000）',
        isPublished: !!port3000Record,
        url: port3000Record?.content ? `https://${subdomain}-3000.yourdomain.com` : undefined,
      },
      port7900: {
        name: 'Symbol Node Websocket',
        description: 'Websocket サーバー（ポート 7900）',
        isPublished: !!port7900Record,
        url: port7900Record?.content ? `wss://${subdomain}-7900.yourdomain.com` : undefined,
      },
    });
  } catch (err) {
    console.error('Failed to get publish status:', err);
    res.status(500).json({ error: 'Failed to get publish status' });
  }
});

app.post('/api/publish', async (req, res) => {
  if (!PUBLISH_IMPLEMENTED) {
    return res.status(501).json({ error: PUBLISH_NOT_IMPLEMENTED_MESSAGE });
  }
  try {
    const { ports, subdomain } = req.body;
    const token = publishConfig.cloudflareToken as string;
    const zoneId = publishConfig.cloudflareZoneId as string;

    if (!token || !zoneId) {
      return res.status(400).json({ error: 'Cloudflare credentials not configured' });
    }

    const operations = [];

    if (ports.port3000) {
      operations.push(
        fetch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            type: 'CNAME',
            name: `${subdomain}-3000`,
            content: 'localhost',
            ttl: 3600,
          }),
        })
      );
    }

    if (ports.port7900) {
      operations.push(
        fetch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            type: 'CNAME',
            name: `${subdomain}-7900`,
            content: 'localhost',
            ttl: 3600,
          }),
        })
      );
    }

    await Promise.all(operations);

    publishConfig.lastPublishedAt = new Date().toISOString();
    savePublishConfig();

    res.json({ success: true, published: true });
  } catch (err) {
    console.error('Failed to publish network:', err);
    res.status(500).json({ error: 'Failed to publish network' });
  }
});

app.delete('/api/publish', async (_req, res) => {
  if (!PUBLISH_IMPLEMENTED) {
    return res.status(501).json({ error: PUBLISH_NOT_IMPLEMENTED_MESSAGE });
  }
  try {
    const token = publishConfig.cloudflareToken as string;
    const zoneId = publishConfig.cloudflareZoneId as string;

    if (!token || !zoneId) {
      return res.status(400).json({ error: 'Cloudflare credentials not configured' });
    }

    // Get all DNS records and delete ones we created
    const cf = await fetch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    const data = (await cf.json()) as { result?: Array<{ id: string; name: string }> };
    const records = data.result || [];

    const subdomain = publishConfig.subdomain as string || 'symbol-network';
    const toDelete = records.filter((r) => r.name?.includes(subdomain));

    await Promise.all(
      toDelete.map((record) =>
        fetch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records/${record.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        })
      )
    );

    delete publishConfig.lastPublishedAt;
    savePublishConfig();

    res.json({ success: true, published: false });
  } catch (err) {
    console.error('Failed to unpublish network:', err);
    res.status(500).json({ error: 'Failed to unpublish network' });
  }
});

// =============================================================================
// Explorer reverse proxy — serve the Explorer SPA through symbol-manager
// =============================================================================
// The Explorer container runs on port 4000 internally (exposed as 8090).
// To avoid cross-origin issues (browser at :4000 vs Explorer at :8090),
// we also proxy /explorer-smd/* requests to the Explorer container.
// The user can access the Explorer at http://localhost:4000/explorer-smd/
// and everything (REST, WS, config) stays same-origin.

const EXPLORER_INTERNAL_URL = `http://${EXPLORER_CONTAINER}:4000`;

// Serve Explorer config at /config (Explorer's loadConfig fetches window.location.origin + '/config')
// This route is only hit when Explorer is accessed through symbol-manager proxy.
app.get('/config', async (_req, res) => {
  try {
    const upstream = await fetch(`${EXPLORER_INTERNAL_URL}/config`);
    if (!upstream.ok) throw new Error(`Explorer config: ${upstream.status}`);
    const config = await upstream.json();
    // Inject network name so the runtime script can display it in the header
    if (explorerNetworkName) config.networkName = explorerNetworkName;
    // Rewrite nodeWatch to relative URL so it works from any host
    if (config.endpoints) config.endpoints.nodeWatch = '/api/explorer-proxy';
    res.json(config);
  } catch {
    res.status(404).json({ error: 'Explorer not running' });
  }
});

// Proxy all /explorer-smd/* to the Explorer container
app.use('/explorer-smd', async (req, res, next) => {
  // Don't proxy if Explorer container isn't running
  const subPath = req.url || '/';  // Express strips the mount path
  const target = `${EXPLORER_INTERNAL_URL}${subPath}`;
  try {
    const opts: RequestInit = {
      method: req.method,
      headers: { 'Content-Type': req.headers['content-type'] || 'application/octet-stream' },
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      opts.body = JSON.stringify(req.body);
    }
    const upstream = await fetch(target, opts);
    res.status(upstream.status);
    upstream.headers.forEach((v, k) => {
      if (!['transfer-encoding', 'content-encoding', 'connection'].includes(k.toLowerCase())) {
        res.setHeader(k, v);
      }
    });
    // Override Cache-Control to prevent stale Explorer pages
    if (subPath === '/' || subPath === '/index.html') {
      res.setHeader('Cache-Control', 'no-cache');
    }
    const body = Buffer.from(await upstream.arrayBuffer());

    // Inject network-name display script into HTML pages
    if ((subPath === '/' || subPath === '/index.html') && explorerNetworkName) {
      let html = body.toString('utf-8');
      // Sanitise the name for safe embedding in a JS string literal
      const safeName = explorerNetworkName
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/</g, '\\x3c')
        .replace(/>/g, '\\x3e');
      // Small runtime script:
      //  • Updates document.title with the network name
      //  • Appends a subtitle <div> inside the Explorer header (.header-title)
      //  • Also patches the mobile menu title
      const script = [
        '<script>!function(){',
        `var n="${safeName}";`,
        'document.title=n+" | Explorer";',
        'var t=setInterval(function(){',
        'var h=document.querySelector(".header-title");',
        'if(h&&!document.getElementById("nn-sub")){',
        'clearInterval(t);',
        'var d=document.createElement("div");',
        'd.id="nn-sub";',
        'd.style.cssText="font-size:14px;color:#6b7280;font-weight:normal;text-transform:none;letter-spacing:0;margin-top:-4px";',
        'd.textContent=n;',
        'h.appendChild(d)',
        '}',
        '},300)',
        '}()</script>',
      ].join('');
      html = html.replace('</head>', script + '</head>');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(html);
      return;
    }

    res.send(body);
  } catch {
    // Explorer container not running – fall through to SPA catch-all
    next();
  }
});

// =============================================================================
// REST gateway reverse proxy (for Explorer frontend)
// =============================================================================
// The Explorer Vue app (running in the user's browser) calls
// http://localhost:{apiNodePort}/... to reach the Symbol REST gateway.
// By setting apiNodePort to the symbol-manager port and proxying here,
// we can intercept known-bad requests (e.g. finalization/proof/epoch/0).
//
// Only activated for paths that look like Symbol REST endpoints and do NOT
// start with /api/ (our own routes) or match static frontend assets.

const REST_PROXY_PATHS = /^\/(node|chain|blocks?|transactions?|transactionStatus|accounts?|mosaics?|namespaces?|metadata|receipts|statements|finalization|network|multisig|restrictions?|lock|secretlock|hashlock)(\/|$)/;

// Return valid finalization proof for epoch 0 (it never exists but SDK
// expects the full shape including messageGroups array)
app.get('/finalization/proof/epoch/0', (_req, res) => {
  res.json({
    version: 1,
    finalizationEpoch: 0,
    finalizationPoint: 0,
    height: '1',
    hash: '0'.repeat(64),
    messageGroups: [],
  });
});

app.use((req, res, next) => {
  if (!REST_PROXY_PATHS.test(req.path)) return next();

  const target = `http://${NODE_REST_HOST}:${NODE_REST_PORT}${req.originalUrl}`;
  const opts: RequestInit = {
    method: req.method,
    headers: { 'Content-Type': req.headers['content-type'] || 'application/json' },
  };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    opts.body = JSON.stringify(req.body);
  }

  fetch(target, opts)
    .then(async (upstream) => {
      res.status(upstream.status);
      upstream.headers.forEach((v, k) => {
        if (!['transfer-encoding', 'content-encoding', 'connection'].includes(k.toLowerCase())) {
          res.setHeader(k, v);
        }
      });
      const body = await upstream.text();
      res.send(body);
    })
    .catch(() => {
      res.status(502).json({ code: 'ProxyError', message: 'REST gateway unreachable' });
    });
});

// =============================================================================
// Static file serving (production build)
// =============================================================================

const FRONTEND_DIST = path.resolve(__dirname, '../frontend/dist');
if (fs.existsSync(FRONTEND_DIST)) {
  app.use(express.static(FRONTEND_DIST));
  app.get('{*path}', (_req, res) => {
    res.sendFile(path.join(FRONTEND_DIST, 'index.html'));
  });
}

// =============================================================================
// Start server
// =============================================================================

const PORT = process.env.PORT || 4000;
server.listen(PORT, () => {
  console.log(`\n  🚀  Symbol Network Manager API running on port ${PORT}`);
  console.log(`  📁  Shared directory: ${SHARED_DIR}`);
  console.log(`  🔌  WebSocket ready for real-time logs\n`);

  // ── Auto-detect running Symbol node on startup ───────────────────────
  detectRunningNode();
});

/**
 * Check whether Symbol node containers are already running (e.g. after a
 * manager container restart).  If they are, re-join the docker_default
 * network and update internal state so the UI shows the correct status.
 */
async function detectRunningNode() {
  try {
    const { execSync } = await import('child_process');

    // Look for a running container whose name matches the typical
    // symbol-bootstrap naming convention (e.g. "docker-api-node-1",
    // "docker-peer-node-0-1", etc.)
    const psOutput = execSync(
      'docker ps --format "{{.Names}}" 2>/dev/null',
      { encoding: 'utf8', timeout: 5000 }
    ).trim();

    if (!psOutput) return;

    const containers = psOutput.split('\n').map((s) => s.trim()).filter(Boolean);
    const nodeRunning = containers.some(
      (name) => /api-node|peer-node|rest-gateway/.test(name)
    );

    if (!nodeRunning) {
      console.log('  ℹ️  No Symbol node containers detected.');
      return;
    }

    console.log(`  🔍  Detected running Symbol containers: ${containers.filter((n) => /api-node|peer-node|rest-gateway|db/.test(n)).join(', ')}`);

    // Re-join docker_default network so we can reach rest-gateway by name
    try {
      execSync('docker network connect docker_default symbol-manager 2>/dev/null || true');
      NODE_REST_HOST = 'rest-gateway';
      console.log('  🔗  Re-joined docker_default network — REST host set to rest-gateway');
    } catch { /* already connected or unavailable */ }

    // Update internal state
    networkStatus.state = 'running';
    networkStatus.lastCommand = '(auto-detected on startup)';
    networkStatus.lastCommandTime = new Date().toISOString();
    broadcast('STATUS', networkStatus);

    // Immediately poll health so the UI indicator updates right away
    await pollNodeHealth();
    broadcast('NODE_HEALTH', nodeHealth);

    broadcastLog('[System] ♻️  既存のSymbolノードコンテナを検出しました — 状態を「稼働中」に復元しました\n');
  } catch (err: any) {
    console.log(`  ⚠️  Auto-detect skipped: ${err.message}`);
  }
}
