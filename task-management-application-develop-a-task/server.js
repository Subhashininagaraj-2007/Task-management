import { createHmac, pbkdf2Sync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');
const TOKEN_SECRET = process.env.TOKEN_SECRET || 'taskdesk-local-development-secret';
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PASSWORD_ITERATIONS = 120_000;
const BODY_LIMIT = 1_000_000;

const STATUS_VALUES = new Set(['todo', 'in-progress', 'done']);
const PRIORITY_VALUES = new Set(['low', 'medium', 'high']);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon'
};

const emptyStore = () => ({
  users: [],
  tasks: [],
  meta: {
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }
});

class JsonStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = emptyStore();
    this.queue = Promise.resolve();
  }

  async init() {
    await mkdir(path.dirname(this.filePath), { recursive: true });

    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.data = {
        users: Array.isArray(parsed.users) ? parsed.users : [],
        tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
        meta: parsed.meta && typeof parsed.meta === 'object' ? parsed.meta : emptyStore().meta
      };
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }

      await this.save();
    }
  }

  snapshot() {
    return structuredClone(this.data);
  }

  async mutate(mutator) {
    const run = this.queue.then(async () => {
      const result = await mutator(this.data);
      this.data.meta.updatedAt = new Date().toISOString();
      await this.save();
      return result;
    });

    this.queue = run.catch(() => {});
    return run;
  }

  async save() {
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(this.data, null, 2)}\n`, 'utf8');
    await rename(tmpPath, this.filePath);
  }
}

class EventHub {
  constructor() {
    this.clients = new Map();
  }

  add(userId, res) {
    if (!this.clients.has(userId)) {
      this.clients.set(userId, new Set());
    }

    this.clients.get(userId).add(res);

    return () => {
      const set = this.clients.get(userId);
      if (!set) {
        return;
      }

      set.delete(res);
      if (set.size === 0) {
        this.clients.delete(userId);
      }
    };
  }

  publish(userId, event, payload) {
    const set = this.clients.get(userId);
    if (!set) {
      return;
    }

    const body = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of set) {
      res.write(body);
    }
  }
}

export function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

export function toPublicUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    createdAt: user.createdAt
  };
}

export function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const hash = pbkdf2Sync(String(password), salt, PASSWORD_ITERATIONS, 32, 'sha256').toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, storedHash) {
  const [salt, expected] = String(storedHash || '').split(':');
  if (!salt || !expected) {
    return false;
  }

  const actual = hashPassword(password, salt).split(':')[1];
  const actualBuffer = Buffer.from(actual, 'hex');
  const expectedBuffer = Buffer.from(expected, 'hex');
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

export function signToken(payload, secret = TOKEN_SECRET) {
  const tokenBody = Buffer.from(JSON.stringify({
    ...payload,
    exp: Date.now() + TOKEN_TTL_MS
  })).toString('base64url');
  const signature = createHmac('sha256', secret).update(tokenBody).digest('base64url');
  return `${tokenBody}.${signature}`;
}

export function verifyToken(token, secret = TOKEN_SECRET) {
  const [tokenBody, signature] = String(token || '').split('.');
  if (!tokenBody || !signature) {
    return null;
  }

  const expected = createHmac('sha256', secret).update(tokenBody).digest('base64url');
  const expectedBuffer = Buffer.from(expected);
  const signatureBuffer = Buffer.from(signature);

  if (expectedBuffer.length !== signatureBuffer.length || !timingSafeEqual(expectedBuffer, signatureBuffer)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(tokenBody, 'base64url').toString('utf8'));
    if (!payload.sub || Date.now() > Number(payload.exp || 0)) {
      return null;
    }

    return payload;
  } catch {
    return null;
  }
}

export function sanitizeTaskInput(input, partial = false) {
  const task = {};

  if (!partial || Object.hasOwn(input, 'title')) {
    const title = String(input.title || '').trim();
    if (title.length < 2) {
      throw httpError(400, 'Task title must be at least 2 characters.');
    }
    task.title = title.slice(0, 140);
  }

  if (!partial || Object.hasOwn(input, 'description')) {
    task.description = String(input.description || '').trim().slice(0, 1000);
  }

  if (!partial || Object.hasOwn(input, 'status')) {
    const status = input.status || 'todo';
    if (!STATUS_VALUES.has(status)) {
      throw httpError(400, 'Invalid task status.');
    }
    task.status = status;
  }

  if (!partial || Object.hasOwn(input, 'priority')) {
    const priority = input.priority || 'medium';
    if (!PRIORITY_VALUES.has(priority)) {
      throw httpError(400, 'Invalid task priority.');
    }
    task.priority = priority;
  }

  if (!partial || Object.hasOwn(input, 'dueDate')) {
    const dueDate = String(input.dueDate || '').trim();
    if (dueDate && !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
      throw httpError(400, 'Due date must use YYYY-MM-DD format.');
    }
    task.dueDate = dueDate || null;
  }

  return task;
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(payload));
}

function sendError(res, error) {
  const status = error.status || 500;
  const message = status === 500 ? 'Something went wrong.' : error.message;
  sendJson(res, status, { error: message });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let body = '';

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(httpError(413, 'Request body is too large.'));
        req.destroy();
        return;
      }
      body += chunk;
    });

    req.on('end', () => {
      if (!body) {
        resolve({});
        return;
      }

      try {
        resolve(JSON.parse(body));
      } catch {
        reject(httpError(400, 'Request body must be valid JSON.'));
      }
    });

    req.on('error', reject);
  });
}

function extractToken(req, url) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) {
    return header.slice(7);
  }

  return url.searchParams.get('token');
}

async function getCurrentUser(req, url, context) {
  const token = extractToken(req, url);
  const payload = verifyToken(token, context.tokenSecret);
  if (!payload) {
    throw httpError(401, 'Please sign in again.');
  }

  const user = context.store.data.users.find((candidate) => candidate.id === payload.sub);
  if (!user) {
    throw httpError(401, 'Please sign in again.');
  }

  return user;
}

function sortTasks(tasks) {
  const statusRank = { todo: 0, 'in-progress': 1, done: 2 };
  const priorityRank = { high: 0, medium: 1, low: 2 };

  return [...tasks].sort((a, b) => {
    if (statusRank[a.status] !== statusRank[b.status]) {
      return statusRank[a.status] - statusRank[b.status];
    }
    if (priorityRank[a.priority] !== priorityRank[b.priority]) {
      return priorityRank[a.priority] - priorityRank[b.priority];
    }
    return String(a.dueDate || '9999-12-31').localeCompare(String(b.dueDate || '9999-12-31'));
  });
}

async function handleAuth(req, res, url, context) {
  if (req.method === 'POST' && url.pathname === '/api/auth/register') {
    const body = await readJsonBody(req);
    const email = normalizeEmail(body.email);
    const password = String(body.password || '');
    const name = String(body.name || '').trim().slice(0, 80);

    if (!name) {
      throw httpError(400, 'Name is required.');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw httpError(400, 'Enter a valid email address.');
    }
    if (password.length < 8) {
      throw httpError(400, 'Password must be at least 8 characters.');
    }

    const user = await context.store.mutate((data) => {
      if (data.users.some((candidate) => candidate.email === email)) {
        throw httpError(409, 'An account already exists for that email.');
      }

      const created = {
        id: `usr_${randomUUID()}`,
        name,
        email,
        passwordHash: hashPassword(password),
        createdAt: new Date().toISOString()
      };

      data.users.push(created);
      return created;
    });

    const token = signToken({ sub: user.id }, context.tokenSecret);
    sendJson(res, 201, { user: toPublicUser(user), token });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/login') {
    const body = await readJsonBody(req);
    const email = normalizeEmail(body.email);
    const password = String(body.password || '');
    const user = context.store.data.users.find((candidate) => candidate.email === email);

    if (!user || !verifyPassword(password, user.passwordHash)) {
      throw httpError(401, 'Email or password is incorrect.');
    }

    const token = signToken({ sub: user.id }, context.tokenSecret);
    sendJson(res, 200, { user: toPublicUser(user), token });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/auth/me') {
    const user = await getCurrentUser(req, url, context);
    sendJson(res, 200, { user: toPublicUser(user) });
    return true;
  }

  return false;
}

async function handleTasks(req, res, url, context) {
  if (!url.pathname.startsWith('/api/tasks')) {
    return false;
  }

  const user = await getCurrentUser(req, url, context);
  const taskId = url.pathname.match(/^\/api\/tasks\/([^/]+)$/)?.[1];

  if (req.method === 'GET' && url.pathname === '/api/tasks') {
    const tasks = context.store.data.tasks.filter((task) => task.ownerId === user.id);
    sendJson(res, 200, { tasks: sortTasks(tasks) });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/tasks') {
    const input = sanitizeTaskInput(await readJsonBody(req));
    const now = new Date().toISOString();
    const task = {
      id: `tsk_${randomUUID()}`,
      ownerId: user.id,
      ...input,
      createdAt: now,
      updatedAt: now
    };

    await context.store.mutate((data) => {
      data.tasks.push(task);
    });

    context.events.publish(user.id, 'tasks:changed', { action: 'created', task });
    sendJson(res, 201, { task });
    return true;
  }

  if (req.method === 'PATCH' && taskId) {
    const updates = sanitizeTaskInput(await readJsonBody(req), true);
    let updatedTask;

    await context.store.mutate((data) => {
      const task = data.tasks.find((candidate) => candidate.id === taskId && candidate.ownerId === user.id);
      if (!task) {
        throw httpError(404, 'Task not found.');
      }

      Object.assign(task, updates, { updatedAt: new Date().toISOString() });
      updatedTask = structuredClone(task);
    });

    context.events.publish(user.id, 'tasks:changed', { action: 'updated', task: updatedTask });
    sendJson(res, 200, { task: updatedTask });
    return true;
  }

  if (req.method === 'DELETE' && taskId) {
    let deletedTask;

    await context.store.mutate((data) => {
      const index = data.tasks.findIndex((candidate) => candidate.id === taskId && candidate.ownerId === user.id);
      if (index === -1) {
        throw httpError(404, 'Task not found.');
      }

      deletedTask = data.tasks[index];
      data.tasks.splice(index, 1);
    });

    context.events.publish(user.id, 'tasks:changed', { action: 'deleted', task: deletedTask });
    sendJson(res, 200, { ok: true });
    return true;
  }

  return false;
}

async function handleEvents(req, res, url, context) {
  if (req.method !== 'GET' || url.pathname !== '/api/events') {
    return false;
  }

  const user = await getCurrentUser(req, url, context);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive'
  });

  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);

  const remove = context.events.add(user.id, res);
  const heartbeat = setInterval(() => {
    res.write(`event: heartbeat\ndata: ${JSON.stringify({ at: new Date().toISOString() })}\n\n`);
  }, 25_000);

  req.on('close', () => {
    clearInterval(heartbeat);
    remove();
  });

  return true;
}

async function serveStatic(req, res, url, publicDir) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return false;
  }

  const requestedPath = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
  const filePath = path.resolve(publicDir, `.${requestedPath}`);

  const publicRoot = path.resolve(publicDir);
  if (filePath !== publicRoot && !filePath.startsWith(`${publicRoot}${path.sep}`)) {
    sendJson(res, 403, { error: 'Forbidden.' });
    return true;
  }

  let fileStat;
  try {
    fileStat = await stat(filePath);
  } catch {
    return false;
  }

  if (!fileStat.isFile()) {
    return false;
  }

  res.writeHead(200, {
    'Content-Type': MIME_TYPES[path.extname(filePath)] || 'application/octet-stream',
    'Cache-Control': filePath.endsWith('index.html') ? 'no-store' : 'public, max-age=3600'
  });

  if (req.method === 'HEAD') {
    res.end();
    return true;
  }

  createReadStream(filePath).pipe(res);
  return true;
}

async function handleRequest(req, res, context) {
  const url = new URL(req.url || '/', 'http://localhost');

  try {
    if (url.pathname.startsWith('/api/')) {
      const handled = await handleAuth(req, res, url, context)
        || await handleTasks(req, res, url, context)
        || await handleEvents(req, res, url, context);

      if (!handled) {
        sendJson(res, 404, { error: 'Not found.' });
      }
      return;
    }

    const served = await serveStatic(req, res, url, context.publicDir);
    if (!served) {
      res.writeHead(302, { Location: '/' });
      res.end();
    }
  } catch (error) {
    if (!res.headersSent) {
      sendError(res, error);
      return;
    }

    res.destroy(error);
  }
}

export function createApp(options = {}) {
  const context = {
    store: new JsonStore(options.storePath || STORE_PATH),
    events: new EventHub(),
    publicDir: options.publicDir || PUBLIC_DIR,
    tokenSecret: options.tokenSecret || TOKEN_SECRET
  };

  const server = http.createServer((req, res) => handleRequest(req, res, context));
  return {
    server,
    context,
    ready: context.store.init()
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = createApp();
  await app.ready;
  app.server.listen(DEFAULT_PORT, () => {
    console.log(`Taskdesk is running at http://localhost:${DEFAULT_PORT}`);
  });
}
