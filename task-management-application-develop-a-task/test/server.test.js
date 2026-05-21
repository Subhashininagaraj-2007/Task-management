import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp, hashPassword, sanitizeTaskInput, signToken, verifyPassword, verifyToken } from '../server.js';

test('password hashing verifies the original password only', () => {
  const storedHash = hashPassword('correct horse battery staple');

  assert.equal(verifyPassword('correct horse battery staple', storedHash), true);
  assert.equal(verifyPassword('wrong password', storedHash), false);
});

test('signed tokens reject tampered payloads', () => {
  const token = signToken({ sub: 'usr_123' }, 'test-secret');
  assert.equal(verifyToken(token, 'test-secret').sub, 'usr_123');

  const [body, signature] = token.split('.');
  const tampered = `${Buffer.from(JSON.stringify({ sub: 'usr_other', exp: Date.now() + 10000 })).toString('base64url')}.${signature}`;

  assert.equal(verifyToken(tampered, 'test-secret'), null);
  assert.equal(verifyToken(`${body}.bad-signature`, 'test-secret'), null);
});

test('task input is normalized and validated', () => {
  assert.deepEqual(sanitizeTaskInput({
    title: '  Ship dashboard  ',
    description: '  Make it responsive  ',
    status: 'in-progress',
    priority: 'high',
    dueDate: '2026-06-01'
  }), {
    title: 'Ship dashboard',
    description: 'Make it responsive',
    status: 'in-progress',
    priority: 'high',
    dueDate: '2026-06-01'
  });

  assert.throws(() => sanitizeTaskInput({ title: 'x' }), /at least 2 characters/);
  assert.throws(() => sanitizeTaskInput({ title: 'Valid title', status: 'blocked' }), /Invalid task status/);
});

test('API keeps users scoped to their own tasks', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'taskdesk-'));
  const app = createApp({
    storePath: path.join(dir, 'store.json'),
    tokenSecret: 'test-secret'
  });
  await app.ready;

  await new Promise((resolve) => app.server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  try {
    const userA = await request(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      body: {
        name: 'Avery',
        email: 'avery@example.com',
        password: 'password123'
      }
    });
    const userB = await request(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      body: {
        name: 'Blake',
        email: 'blake@example.com',
        password: 'password123'
      }
    });

    const created = await request(`${baseUrl}/api/tasks`, {
      method: 'POST',
      token: userA.token,
      body: {
        title: 'Private task',
        description: '',
        status: 'todo',
        priority: 'medium',
        dueDate: ''
      }
    });

    const bTasks = await request(`${baseUrl}/api/tasks`, {
      token: userB.token
    });

    assert.equal(created.task.title, 'Private task');
    assert.deepEqual(bTasks.tasks, []);

    const denied = await fetch(`${baseUrl}/api/tasks/${created.task.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${userB.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ status: 'done' })
    });

    assert.equal(denied.status, 404);
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

async function request(url, options = {}) {
  const response = await fetch(url, {
    method: options.method || 'GET',
    headers: {
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...(options.body ? { 'Content-Type': 'application/json' } : {})
    },
    body: options.body ? JSON.stringify(options.body) : undefined
  });

  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error || 'Request failed.');
  }

  return payload;
}
