const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { afterEach, test } = require('node:test');
const { createServer } = require('./SERVER.JS');

const fixtures = [];
const adminAuthorization = `Basic ${Buffer.from('admin:festival-test-password').toString('base64')}`;

async function startServer() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'festival-tickets-'));
  const server = createServer({
    adminPassword: 'festival-test-password',
    dataFile: path.join(directory, 'tickets.json')
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  fixtures.push({ directory, server });
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

async function adminFetch(base, route, options = {}) {
  return fetch(`${base}${route}`, {
    ...options,
    headers: {
      Authorization: adminAuthorization,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers
    }
  });
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(async ({ directory, server }) => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  }));
});

test('public ticket requests require admin approval before a QR code is available', async () => {
  const base = await startServer();
  const requestResponse = await fetch(`${base}/api/requests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ customerName: 'Ada Guest' })
  });
  assert.equal(requestResponse.status, 201);
  const { ticket: request } = await requestResponse.json();
  assert.equal(request.status, 'pending');

  const unauthenticated = await fetch(`${base}/api/tickets`);
  assert.equal(unauthenticated.status, 401);
  assert.equal((await fetch(`${base}/admin`)).status, 401);
  const dashboard = await adminFetch(base, '/admin');
  assert.equal(dashboard.status, 200);
  assert.match(await dashboard.text(), /id="create-form"/);
  assert.equal((await adminFetch(base, '/ADMIN.JS')).status, 200);

  const qrBeforeApproval = await adminFetch(base, `/api/tickets/${request.id}/qr`);
  assert.equal(qrBeforeApproval.status, 409);

  const approval = await adminFetch(base, `/api/requests/${request.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ decision: 'approve' })
  });
  assert.equal(approval.status, 200);
  assert.equal((await approval.json()).ticket.status, 'approved');

  const qrResponse = await adminFetch(base, `/api/tickets/${request.id}/qr`);
  assert.equal(qrResponse.status, 200);
  assert.match((await qrResponse.json()).dataUrl, /^data:image\/png;base64,/);

  const repeatedDecision = await adminFetch(base, `/api/requests/${request.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ decision: 'deny' })
  });
  assert.equal(repeatedDecision.status, 409);
});

test('admin-created tickets have unique QR codes and can only be checked in once', async () => {
  const base = await startServer();
  const create = (customerName) => adminFetch(base, '/api/tickets', {
    method: 'POST',
    body: JSON.stringify({ customerName })
  });
  const firstResponse = await create('Guest One');
  const secondResponse = await create('Guest Two');
  assert.equal(firstResponse.status, 201);
  assert.equal(secondResponse.status, 201);
  const first = (await firstResponse.json()).ticket;
  const second = (await secondResponse.json()).ticket;
  assert.notEqual(first.id, second.id);
  assert.equal(first.status, 'approved');

  const checks = await Promise.all([first.id, first.id].map((ticketId) => adminFetch(base, '/api/check-ins', {
    method: 'POST',
    body: JSON.stringify({ ticketId })
  })));
  assert.deepEqual(checks.map((response) => response.status).sort(), [200, 409]);
  const list = await adminFetch(base, '/api/tickets');
  const { tickets } = await list.json();
  assert.equal(tickets.find((ticket) => ticket.id === first.id).status, 'used');
});

test('denied requests cannot be checked in', async () => {
  const base = await startServer();
  const request = await fetch(`${base}/api/requests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ customerName: 'Guest Three' })
  });
  const { ticket } = await request.json();
  const denial = await adminFetch(base, `/api/requests/${ticket.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ decision: 'deny' })
  });
  assert.equal(denial.status, 200);
  assert.equal((await denial.json()).ticket.status, 'denied');
  const checkIn = await adminFetch(base, '/api/check-ins', {
    method: 'POST',
    body: JSON.stringify({ ticketId: ticket.id })
  });
  assert.equal(checkIn.status, 409);
});
