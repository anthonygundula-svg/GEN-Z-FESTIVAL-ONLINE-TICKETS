const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { afterEach, test } = require('node:test');
const { createServer } = require('./SERVER.JS');

const fixtures = [];
const adminAuthorization = `Basic ${Buffer.from('admin:festival-test-password').toString('base64')}`;

async function startServer({
  supabaseEnabled = true,
  supabaseStateAvailable = true,
  dataStore = 'file'
} = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'festival-tickets-'));
  const dataFile = path.join(directory, 'tickets.json');
  const supabaseRows = [];
  const supabaseApp = { state: { tickets: [], accounts: [], sessions: [] } };
  const supabase = supabaseEnabled ? http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    if (req.url.startsWith('/rest/v1/festival_app_state')) {
      if (!supabaseStateAvailable) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'festival_app_state table not found' }));
        return;
      }
      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([{ state: supabaseApp.state }]));
      } else {
        supabaseApp.state = body.state;
        res.writeHead(204);
        res.end();
      }
      return;
    }
    supabaseRows.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      row: body
    });
    res.writeHead(201);
    res.end();
  }) : undefined;
  if (supabase) await new Promise((resolve) => supabase.listen(0, '127.0.0.1', resolve));
  const supabaseAddress = supabase?.address();
  const supabaseUrl = supabaseAddress ? `http://127.0.0.1:${supabaseAddress.port}` : undefined;
  const server = createServer({
    adminPassword: 'festival-test-password',
    dataStore,
    dataFile,
    supabaseUrl,
    supabaseServiceRoleKey: supabaseEnabled ? 'test-service-role-key' : undefined
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  fixtures.push({ dataStore, directory, dataFile, server, supabase, supabaseApp, supabaseRows, supabaseUrl });
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

async function restartServer(fixture) {
  await new Promise((resolve, reject) => fixture.server.close((error) => error ? reject(error) : resolve()));
  fixture.server = createServer({
    adminPassword: 'festival-test-password',
    dataStore: fixture.dataStore,
    dataFile: fixture.dataFile,
    supabaseUrl: fixture.supabaseUrl,
    supabaseServiceRoleKey: 'test-service-role-key'
  });
  await new Promise((resolve) => fixture.server.listen(0, '127.0.0.1', resolve));
  const address = fixture.server.address();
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

async function registerCustomer(base, email = 'guest@example.com') {
  const response = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'customer-test-password' })
  });
  assert.equal(response.status, 201);
  const result = await response.json();
  return {
    user: result.user,
    cookie: response.headers.get('set-cookie').split(';')[0]
  };
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(async ({ directory, server, supabase }) => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (supabase) await new Promise((resolve, reject) => supabase.close((error) => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  }));
});

test('public ticket requests require admin approval before a QR code is available', async () => {
  const base = await startServer();
  const unauthenticatedRequest = await fetch(`${base}/api/requests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ customerName: 'Ada Guest', whatsappNumber: '+255 712 345 678', paymentReference: 'TXN-12345' })
  });
  assert.equal(unauthenticatedRequest.status, 401);

  const customer = await registerCustomer(base);
  const missingReference = await fetch(`${base}/api/requests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: customer.cookie },
    body: JSON.stringify({ customerName: 'Ada Guest', whatsappNumber: '+255 712 345 678' })
  });

  assert.equal(missingReference.status, 400);

  const missingWhatsApp = await fetch(`${base}/api/requests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: customer.cookie },
    body: JSON.stringify({ customerName: 'Ada Guest', paymentReference: 'TXN-12345' })
  });
  assert.equal(missingWhatsApp.status, 400);

  const invalidWhatsApp = await fetch(`${base}/api/requests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: customer.cookie },
    body: JSON.stringify({ customerName: 'Ada Guest', whatsappNumber: 'not-a-number', paymentReference: 'TXN-12345' })
  });
  assert.equal(invalidWhatsApp.status, 400);

  const requestResponse = await fetch(`${base}/api/requests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: customer.cookie },
    body: JSON.stringify({ customerName: 'Ada Guest', whatsappNumber: '+255 712 345 678', paymentReference: 'TXN-12345' })
  });
  assert.equal(requestResponse.status, 201);
  const { ticket: request } = await requestResponse.json();
  assert.equal(request.status, 'pending');
  assert.equal(request.whatsappNumber, '+255 712 345 678');
  assert.equal(request.priceTzs, 15000);
  assert.equal(request.paymentReference, 'TXN-12345');
  const supabaseInsert = fixtures.at(-1).supabaseRows[0];
  assert.equal(supabaseInsert.method, 'POST');
  assert.equal(supabaseInsert.url, '/rest/v1/GEN%20Z%20FESTIVAL%20PAYMENTS');
  assert.equal(supabaseInsert.headers.apikey, 'test-service-role-key');
  assert.deepEqual(supabaseInsert.row, {
    PAYMENT_NUMBER: 'TXN-12345',
    PAYER_NAME: 'Ada Guest',
    'NAME OF CUSTOMER': 'Ada Guest',
    'WHATSAPP NUMBER': '+255 712 345 678',
    STATUS: 'pending'
  });
  const customerTickets = await fetch(`${base}/api/customer/tickets`, {
    headers: { Cookie: customer.cookie }
  });
  assert.equal(customerTickets.status, 200);
  assert.deepEqual((await customerTickets.json()).tickets.map((ticket) => ticket.id), [request.id]);
  assert.equal((await fetch(`${base}/api/customer/tickets`)).status, 401);
  const otherCustomer = await registerCustomer(base, 'other@example.com');
  const otherCustomerTickets = await fetch(`${base}/api/customer/tickets`, {
    headers: { Cookie: otherCustomer.cookie }
  });
  assert.deepEqual((await otherCustomerTickets.json()).tickets, []);
  const privateQr = await fetch(`${base}/api/customer/tickets/${request.id}/qr`, {
    headers: { Cookie: otherCustomer.cookie }
  });
  assert.equal(privateQr.status, 404);

  const unauthenticated = await fetch(`${base}/api/tickets`);
  assert.equal(unauthenticated.status, 401);
  assert.equal((await fetch(`${base}/admin`)).status, 401);
  const publicPage = await fetch(base);
  assert.equal(publicPage.status, 200);
  const publicHtml = await publicPage.text();
  assert.match(publicHtml, /href="\/CSS\.STYLE"/);
  assert.match(publicHtml, /id="customer-tickets"/);
  assert.match(publicHtml, /id="whatsapp-number"/);
  assert.match(publicHtml, /WhatsApp number/);
  assert.match(publicHtml, /Download ticket/);
  assert.match(publicHtml, /priceTzs\.toLocaleString/);
  const publicStylesheet = await fetch(`${base}/CSS.STYLE`);
  assert.equal(publicStylesheet.headers.get('content-type'), 'text/css; charset=utf-8');
  assert.match(await publicStylesheet.text(), /--page: #090809/);
  const dashboard = await adminFetch(base, '/admin');
  assert.equal(dashboard.status, 200);
  const dashboardHtml = await dashboard.text();
  assert.match(dashboardHtml, /id="create-form"/);
  assert.match(dashboardHtml, /name="whatsappNumber"/);
  assert.match(dashboardHtml, /<th>WhatsApp<\/th>/);
  assert.match(dashboardHtml, /src="\/JSQR\.JS"/);
  assert.match(dashboardHtml, /class="customer-ticket"/);
  assert.match(dashboardHtml, /id="download-ticket"/);
  assert.equal((await adminFetch(base, '/ADMIN.JS')).status, 200);
  const adminStyles = await adminFetch(base, '/ADMIN.CSS');
  assert.equal(adminStyles.status, 200);
  assert.match(await adminStyles.text(), /\.customer-ticket-banner/);
  const adminScript = await adminFetch(base, '/ADMIN.JS');
  assert.match(await adminScript.text(), /function downloadTicket/);
  assert.equal((await fetch(`${base}/JSQR.JS`)).status, 401);
  const qrDecoder = await adminFetch(base, '/JSQR.JS');
  assert.equal(qrDecoder.status, 200);
  assert.match(qrDecoder.headers.get('content-type'), /javascript/);
  assert.match(await qrDecoder.text(), /jsQR/);
  const listedRequests = await adminFetch(base, '/api/tickets');
  const { tickets } = await listedRequests.json();
  assert.equal(tickets.find((ticket) => ticket.id === request.id).paymentReference, 'TXN-12345');
  assert.equal(tickets.find((ticket) => ticket.id === request.id).priceTzs, 15000);

  const qrBeforeApproval = await adminFetch(base, `/api/tickets/${request.id}/qr`);
  assert.equal(qrBeforeApproval.status, 409);

  const approval = await adminFetch(base, `/api/requests/${request.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ decision: 'approve' })
  });
  assert.equal(approval.status, 200);
  const approved = (await approval.json()).ticket;
  assert.equal(approved.status, 'approved');
  assert.deepEqual(approved.history.map((event) => event.action), ['request_submitted', 'request_approved']);
  assert.equal(approved.reviewedDecision, 'approve');

  const qrResponse = await adminFetch(base, `/api/tickets/${request.id}/qr`);
  assert.equal(qrResponse.status, 200);
  assert.match((await qrResponse.json()).dataUrl, /^data:image\/png;base64,/);
  const customerQrResponse = await fetch(`${base}/api/customer/tickets/${request.id}/qr`, {
    headers: { Cookie: customer.cookie }
  });
  assert.equal(customerQrResponse.status, 200);
  assert.match((await customerQrResponse.json()).dataUrl, /^data:image\/png;base64,/);

  const repeatedDecision = await adminFetch(base, `/api/requests/${request.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ decision: 'deny' })
  });
  assert.equal(repeatedDecision.status, 409);
});

test('payment requests fail clearly when Supabase is not configured', async () => {
  const base = await startServer({ supabaseEnabled: false });
  const customer = await registerCustomer(base);
  const response = await fetch(`${base}/api/requests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: customer.cookie },
    body: JSON.stringify({ customerName: 'Ada Guest', whatsappNumber: '+255 712 345 678', paymentReference: 'TXN-12345' })
  });
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /Supabase is not configured/);
});

test('Supabase-backed account storage reports a migration error instead of a generic server error', async () => {
  const base = await startServer({ dataStore: 'supabase', supabaseStateAvailable: false });
  const response = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'guest@example.com', password: 'customer-test-password' })
  });
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /Apply the festival_app_state migration/);
});

test('admin-created tickets have unique QR codes and can only be checked in once', async () => {
  const base = await startServer();
  const missingWhatsApp = await adminFetch(base, '/api/tickets', {
    method: 'POST',
    body: JSON.stringify({ customerName: 'Guest One' })
  });
  assert.equal(missingWhatsApp.status, 400);

  const create = (customerName) => adminFetch(base, '/api/tickets', {
    method: 'POST',
    body: JSON.stringify({ customerName, whatsappNumber: '+255712345678' })
  });
  const firstResponse = await create('Guest One');
  const secondResponse = await create('Guest Two');
  assert.equal(firstResponse.status, 201);
  assert.equal(secondResponse.status, 201);
  const first = (await firstResponse.json()).ticket;
  const second = (await secondResponse.json()).ticket;
  assert.notEqual(first.id, second.id);
  assert.equal(first.priceTzs, 15000);
  assert.equal(second.priceTzs, 15000);
  assert.equal(first.status, 'approved');

  const checks = await Promise.all([first.id, first.id].map((ticketId) => adminFetch(base, '/api/check-ins', {
    method: 'POST',
    body: JSON.stringify({ ticketId })
  })));
  assert.deepEqual(checks.map((response) => response.status).sort(), [200, 409]);
  const list = await adminFetch(base, '/api/tickets');
  const { tickets } = await list.json();
  const usedTicket = tickets.find((ticket) => ticket.id === first.id);
  assert.equal(usedTicket.status, 'used');
  assert.ok(usedTicket.checkedInAt);
  assert.deepEqual(usedTicket.history.map((event) => event.action), ['ticket_created', 'ticket_checked_in']);
});

test('ticket data and its audit history survive a server restart', async () => {
  const base = await startServer({ dataStore: 'supabase' });
  const customer = await registerCustomer(base, 'persistent@example.com');
  const submitted = await fetch(`${base}/api/requests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: customer.cookie },
    body: JSON.stringify({ customerName: 'Persistent Guest', whatsappNumber: '0712345678', paymentReference: 'TXN-PERSISTENT' })
  });
  const { ticket: request } = await submitted.json();
  await adminFetch(base, `/api/requests/${request.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ decision: 'approve' })
  });

  const restartedBase = await restartServer(fixtures.at(-1));
  const response = await adminFetch(restartedBase, '/api/tickets');
  const { tickets } = await response.json();
  const saved = tickets.find((ticket) => ticket.id === request.id);
  assert.equal(saved.customerName, 'Persistent Guest');
  assert.equal(saved.whatsappNumber, '0712345678');
  assert.equal(saved.priceTzs, 15000);
  assert.equal(saved.status, 'approved');
  assert.deepEqual(saved.history.map((event) => event.action), ['request_submitted', 'request_approved']);
});

test('denied requests cannot be checked in', async () => {
  const base = await startServer();
  const customer = await registerCustomer(base, 'denied@example.com');
  const request = await fetch(`${base}/api/requests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: customer.cookie },
    body: JSON.stringify({ customerName: 'Guest Three', whatsappNumber: '0712345678', paymentReference: 'TXN-THREE' })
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

test('customers can register, sign in, retain a session, and log out', async () => {
  const base = await startServer({ dataStore: 'supabase' });
  const register = (email, password, headers = {}) => fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ email, password })
  });

  const crossOrigin = await register('guest@example.com', 'correct-horse-battery', { Origin: 'https://other.example' });
  assert.equal(crossOrigin.status, 403);

  const created = await register(' Guest@Example.com ', 'correct-horse-battery');
  assert.equal(created.status, 201);
  const createdResult = await created.json();
  assert.equal(createdResult.user.email, 'guest@example.com');
  const sessionCookie = created.headers.get('set-cookie').split(';')[0];
  assert.match(created.headers.get('set-cookie'), /HttpOnly/);
  assert.match(created.headers.get('set-cookie'), /SameSite=Lax/);

  assert.doesNotMatch(JSON.stringify(fixtures.at(-1).supabaseApp.state), /correct-horse-battery/);
  const authenticated = await fetch(`${base}/api/auth/me`, { headers: { Cookie: sessionCookie } });
  assert.deepEqual((await authenticated.json()).user, createdResult.user);

  const duplicate = await register('guest@example.com', 'correct-horse-battery');
  assert.equal(duplicate.status, 409);
  const wrongPassword = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'guest@example.com', password: 'wrong-password' })
  });
  assert.equal(wrongPassword.status, 401);

  const restartedBase = await restartServer(fixtures.at(-1));
  const afterRestart = await fetch(`${restartedBase}/api/auth/me`, { headers: { Cookie: sessionCookie } });
  assert.deepEqual((await afterRestart.json()).user, createdResult.user);
  const loginAfterRestart = await fetch(`${restartedBase}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'guest@example.com', password: 'correct-horse-battery' })
  });
  assert.equal(loginAfterRestart.status, 200);
  assert.deepEqual((await loginAfterRestart.json()).user, createdResult.user);
  assert.equal((await fetch(`${restartedBase}/api/tickets`, { headers: { Cookie: sessionCookie } })).status, 401);

  const logout = await fetch(`${restartedBase}/api/auth/logout`, {
    method: 'POST',
    headers: { Cookie: sessionCookie }
  });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
  const signedOut = await fetch(`${restartedBase}/api/auth/me`, { headers: { Cookie: sessionCookie } });
  assert.equal((await signedOut.json()).user, null);
});
