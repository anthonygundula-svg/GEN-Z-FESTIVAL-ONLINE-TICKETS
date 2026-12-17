const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } = require('node:crypto');
const QRCode = require('qrcode');

/*
 * Setup:
 * 1. Run `npm install`.
 * 2. Copy `.ENV.EXAMPLE` to `.env` and set a private ADMIN_PASSWORD.
 * 3. Run `npm start`; visit `/admin` to manage tickets.
 *
 * Persistence: requests, ticket IDs, decisions, and check-in history are
 * written to DATA_FILE (default: `data/tickets.json`). Keep that file on
 * persistent storage and back it up. QR images are regenerated from each
 * saved ticket ID. The JSON store is for one server process; use a shared
 * database before running multiple server instances.
 */
const ROOT = __dirname;
const MAX_BODY_BYTES = 16 * 1024;
const SESSION_COOKIE = 'festival_session';
const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const DUMMY_PASSWORD_SALT = 'festival-account-login-check';
const SUPABASE_PAYMENTS_TABLE = 'GEN Z FESTIVAL PAYMENTS';
const TICKET_PRICE_TZS = 15000;
const QR_DECODER_PATH = path.relative(ROOT, require.resolve('jsqr'));
const MIME_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8'
};

function jsonResponse(res, status, value) {
  res.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(JSON.stringify(value));
}

function safeTicket(ticket) {
  return {
    id: ticket.id,
    customerName: ticket.customerName,
    whatsappNumber: ticket.whatsappNumber || '',
    priceTzs: TICKET_PRICE_TZS,
    paymentReference: ticket.paymentReference,
    source: ticket.source,
    status: ticket.status,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    reviewedAt: ticket.reviewedAt,
    reviewedDecision: ticket.reviewedDecision,
    checkedInAt: ticket.checkedInAt,
    history: ticket.history || [],
    qrCode: ticket.status === 'approved' || ticket.status === 'used'
  };
}

function recordEvent(ticket, action, actor, at) {
  ticket.history ||= [];
  ticket.history.push({ action, actor, at });
}

function passwordMatches(header, expectedPassword) {
  if (!header?.startsWith('Basic ')) return false;
  let credentials;
  try {
    credentials = Buffer.from(header.slice(6), 'base64').toString('utf8');
  } catch {
    return false;
  }
  const separator = credentials.indexOf(':');
  if (separator < 0 || credentials.slice(0, separator) !== 'admin') return false;
  const actual = Buffer.from(credentials.slice(separator + 1));
  const expected = Buffer.from(expectedPassword);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (error, derivedKey) => {
      if (error) return reject(error);
      resolve({ salt, hash: derivedKey.toString('hex') });
    });
  });
}

function hashSessionToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function requestCookie(req, name) {
  const cookie = req.headers.cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  return cookie?.slice(name.length + 1) || '';
}

function sessionCookie(req, token, maxAge = SESSION_LIFETIME_MS / 1000) {
  const secure = req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

function validEmail(value) {
  return typeof value === 'string'
    && value.length <= 254
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function validWhatsAppNumber(value) {
  if (typeof value !== 'string' || !/^\+?[0-9\s()-]+$/.test(value)) return false;
  const digits = value.replace(/\D/g, '');
  return digits.length >= 7 && digits.length <= 15;
}

async function readJsonBody(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) {
      const error = new Error('Request body is too large.');
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      const error = new Error('Request body must be a JSON object.');
      error.status = 400;
      throw error;
    }
    return body;
  } catch {
    const error = new Error('Request body must be a valid JSON object.');
    error.status = 400;
    throw error;
  }
}

function createServer({
  adminPassword = process.env.ADMIN_PASSWORD,
  dataStore = process.env.DATA_STORE || (process.env.RENDER ? 'supabase' : 'file'),
  dataFile = process.env.DATA_FILE || path.join(ROOT, 'data', 'tickets.json'),
  supabaseUrl = process.env.SUPABASE_URL,
  supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY
} = {}) {
  if (!adminPassword || adminPassword.length < 12) {
    throw new Error('Set ADMIN_PASSWORD to a password with at least 12 characters before starting the server.');
  }
  if (Boolean(supabaseUrl) !== Boolean(supabaseServiceRoleKey)) {
    throw new Error('Set both SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to enable Supabase payment submissions.');
  }
  if (dataStore !== 'file' && dataStore !== 'supabase') {
    throw new Error('DATA_STORE must be either file or supabase.');
  }
  if (process.env.RENDER && dataStore !== 'supabase') {
    throw new Error('Render deployments must use Supabase storage; local file storage is not persistent.');
  }
  if (dataStore === 'supabase' && (!supabaseUrl || !supabaseServiceRoleKey)) {
    throw new Error('Supabase storage requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
  }

  let writes = Promise.resolve();
  const accountsFile = `${dataFile}.accounts.json`;
  let accountWrites = Promise.resolve();
  let supabaseWrites = Promise.resolve();

  async function loadSupabaseState() {
    const endpoint = new URL('/rest/v1/festival_app_state?id=eq.main&select=state', supabaseUrl);
    let response;
    try {
      response = await fetch(endpoint, {
        headers: {
          apikey: supabaseServiceRoleKey,
          Authorization: `Bearer ${supabaseServiceRoleKey}`
        },
        signal: AbortSignal.timeout(10000)
      });
    } catch (cause) {
      const error = new Error('Could not connect to Supabase festival storage.', { cause });
      error.storageError = true;
      throw error;
    }
    if (!response.ok) {
      const details = await response.text();
      const error = new Error(`Could not load persisted festival data from Supabase (${response.status}): ${details}`);
      error.storageError = true;
      throw error;
    }
    let rows;
    try {
      rows = await response.json();
    } catch (cause) {
      const error = new Error('Supabase returned invalid festival storage data.', { cause });
      error.storageError = true;
      throw error;
    }
    const state = rows[0]?.state || { tickets: [], accounts: [], sessions: [] };
    if (!Array.isArray(state.tickets) || !Array.isArray(state.accounts) || !Array.isArray(state.sessions)) {
      const error = new Error('Supabase festival state has an invalid shape.');
      error.storageError = true;
      throw error;
    }
    return state;
  }

  async function saveSupabaseState(state) {
    const endpoint = new URL('/rest/v1/festival_app_state?on_conflict=id', supabaseUrl);
    let response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          apikey: supabaseServiceRoleKey,
          Authorization: `Bearer ${supabaseServiceRoleKey}`,
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates,return=minimal'
        },
        body: JSON.stringify({ id: 'main', state, updated_at: new Date().toISOString() }),
        signal: AbortSignal.timeout(10000)
      });
    } catch (cause) {
      const error = new Error('Could not connect to Supabase festival storage.', { cause });
      error.storageError = true;
      throw error;
    }
    if (!response.ok) {
      const details = await response.text();
      const error = new Error(`Could not save persisted festival data to Supabase (${response.status}): ${details}`);
      error.storageError = true;
      throw error;
    }
  }

  function updateSupabaseState(update) {
    const operation = supabaseWrites.then(async () => {
      const state = await loadSupabaseState();
      const result = await update(state);
      await saveSupabaseState(state);
      return result;
    });
    supabaseWrites = operation.catch(() => {});
    return operation;
  }

  async function loadTickets() {
    if (dataStore === 'supabase') return (await loadSupabaseState()).tickets;
    try {
      const contents = await fs.readFile(dataFile, 'utf8');
      const tickets = JSON.parse(contents);
      if (!Array.isArray(tickets)) throw new Error('Ticket data must be a JSON array.');
      return tickets;
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }

  function updateTickets(update) {
    if (dataStore === 'supabase') {
      return updateSupabaseState((state) => update(state.tickets));
    }
    const operation = writes.then(async () => {
      const tickets = await loadTickets();
      const result = await update(tickets);
      await fs.mkdir(path.dirname(dataFile), { recursive: true });
      const temporaryFile = `${dataFile}.${process.pid}.${randomUUID()}.tmp`;
      await fs.writeFile(temporaryFile, `${JSON.stringify(tickets, null, 2)}\n`, { mode: 0o600 });
      await fs.rename(temporaryFile, dataFile);
      return result;
    });
    writes = operation.catch(() => {});
    return operation;
  }

  async function loadAccounts() {
    if (dataStore === 'supabase') {
      const { accounts, sessions } = await loadSupabaseState();
      return { accounts, sessions };
    }
    try {
      const contents = await fs.readFile(accountsFile, 'utf8');
      const data = JSON.parse(contents);
      if (!data || !Array.isArray(data.accounts) || !Array.isArray(data.sessions)) {
        throw new Error('Account data must contain accounts and sessions arrays.');
      }
      return data;
    } catch (error) {
      if (error.code === 'ENOENT') return { accounts: [], sessions: [] };
      throw error;
    }
  }

  function updateAccounts(update) {
    if (dataStore === 'supabase') {
      return updateSupabaseState((state) => {
        state.sessions = state.sessions.filter((session) => session.expiresAt > Date.now());
        return update(state);
      });
    }
    const operation = accountWrites.then(async () => {
      const data = await loadAccounts();
      data.sessions = data.sessions.filter((session) => session.expiresAt > Date.now());
      const result = await update(data);
      await fs.mkdir(path.dirname(accountsFile), { recursive: true });
      const temporaryFile = `${accountsFile}.${process.pid}.${randomUUID()}.tmp`;
      await fs.writeFile(temporaryFile, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
      await fs.rename(temporaryFile, accountsFile);
      return result;
    });
    accountWrites = operation.catch(() => {});
    return operation;
  }

  async function authenticatedAccount(req) {
    const token = requestCookie(req, SESSION_COOKIE);
    if (!token) return null;
    const tokenHash = hashSessionToken(token);
    const data = await loadAccounts();
    const session = data.sessions.find((item) => item.tokenHash === tokenHash && item.expiresAt > Date.now());
    if (!session) return null;
    const account = data.accounts.find((item) => item.id === session.accountId);
    return account ? { id: account.id, email: account.email } : null;
  }

  async function requireAdmin(req, res) {
    if (passwordMatches(req.headers.authorization, adminPassword)) return true;
    res.writeHead(401, {
      'Cache-Control': 'no-store',
      'WWW-Authenticate': 'Basic realm="GEN-Z Festival Admin", charset="UTF-8"',
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end('Admin authentication required.');
    return false;
  }

  function isSameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  }

  async function serveFile(res, filename, contentType) {
    try {
      const contents = await fs.readFile(path.join(ROOT, filename));
      res.writeHead(200, {
        'Cache-Control': 'no-cache',
        'Content-Type': contentType,
        'X-Content-Type-Options': 'nosniff'
      });
      res.end(contents);
    } catch (error) {
      if (error.code === 'ENOENT') return jsonResponse(res, 404, { error: 'Page not found.' });
      throw error;
    }
  }

  async function handler(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const method = req.method;

    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=()');

    if (pathname === '/admin' || pathname === '/admin/') {
      if (!await requireAdmin(req, res)) return;
      res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'");
      return serveFile(res, 'ADMIN.HTML', MIME_TYPES['.html']);
    }

    if (pathname === '/' || pathname === '/index.html') return serveFile(res, 'INDEX.HTML', MIME_TYPES['.html']);
    if (pathname === '/ADMIN.CSS' || pathname === '/ADMIN.JS' || pathname === '/JSQR.JS') {
      if (!await requireAdmin(req, res)) return;
      const filename = pathname === '/JSQR.JS' ? QR_DECODER_PATH : pathname.slice(1);
      return serveFile(res, filename, MIME_TYPES[path.extname(filename).toLowerCase()]);
    }
    if (pathname === '/CSS.STYLE' || pathname === '/CUSTOMER.HTML' || pathname === '/CUSTOMER.JS') {
      const contentType = pathname === '/CSS.STYLE'
        ? MIME_TYPES['.css']
        : MIME_TYPES[path.extname(pathname).toLowerCase()] || 'text/plain; charset=utf-8';
      return serveFile(res, pathname.slice(1), contentType);
    }

    if (pathname === '/api/auth/me' && method === 'GET') {
      return jsonResponse(res, 200, { user: await authenticatedAccount(req) });
    }

    if (['/api/auth/register', '/api/auth/login', '/api/auth/logout'].includes(pathname)
      && method === 'POST') {
      if (!isSameOrigin(req)) return jsonResponse(res, 403, { error: 'Cross-origin requests are not allowed.' });

      if (pathname === '/api/auth/logout') {
        const token = requestCookie(req, SESSION_COOKIE);
        if (token) {
          const tokenHash = hashSessionToken(token);
          await updateAccounts((data) => {
            data.sessions = data.sessions.filter((session) => session.tokenHash !== tokenHash);
          });
        }
        res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
        return jsonResponse(res, 200, { ok: true });
      }

      const body = await readJsonBody(req);
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const password = typeof body.password === 'string' ? body.password : '';
      if (!validEmail(email)) return jsonResponse(res, 400, { error: 'Enter a valid email address.' });
      if (password.length < 8 || password.length > 128) {
        return jsonResponse(res, 400, { error: 'Password must be between 8 and 128 characters.' });
      }

      if (pathname === '/api/auth/register') {
        const passwordCredentials = await hashPassword(password);
        const token = randomBytes(32).toString('hex');
        const result = await updateAccounts((data) => {
          if (data.accounts.some((account) => account.email === email)) {
            return { error: 'An account with this email already exists.', status: 409 };
          }
          const account = {
            id: randomUUID(),
            email,
            passwordSalt: passwordCredentials.salt,
            passwordHash: passwordCredentials.hash,
            createdAt: new Date().toISOString()
          };
          data.accounts.push(account);
          data.sessions.push({
            tokenHash: hashSessionToken(token),
            accountId: account.id,
            expiresAt: Date.now() + SESSION_LIFETIME_MS
          });
          return { user: { id: account.id, email: account.email }, token };
        });
        if (result.error) return jsonResponse(res, result.status, { error: result.error });
        res.setHeader('Set-Cookie', sessionCookie(req, result.token));
        return jsonResponse(res, 201, { user: result.user });
      }

      const data = await loadAccounts();
      const account = data.accounts.find((item) => item.email === email);
      const passwordCredentials = await hashPassword(password, account?.passwordSalt || DUMMY_PASSWORD_SALT);
      const expectedHash = Buffer.from(account?.passwordHash || ''.padEnd(128, '0'), 'hex');
      const suppliedHash = Buffer.from(passwordCredentials.hash, 'hex');
      if (!account || expectedHash.length !== suppliedHash.length || !timingSafeEqual(expectedHash, suppliedHash)) {
        return jsonResponse(res, 401, { error: 'Email or password is incorrect.' });
      }

      const token = randomBytes(32).toString('hex');
      await updateAccounts((current) => {
        current.sessions.push({
          tokenHash: hashSessionToken(token),
          accountId: account.id,
          expiresAt: Date.now() + SESSION_LIFETIME_MS
        });
      });
      res.setHeader('Set-Cookie', sessionCookie(req, token));
      return jsonResponse(res, 200, { user: { id: account.id, email: account.email } });
    }

    if (pathname === '/api/customer/tickets' && method === 'GET') {
      const account = await authenticatedAccount(req);
      if (!account) return jsonResponse(res, 401, { error: 'Sign in to view your tickets.' });
      const tickets = await loadTickets();
      return jsonResponse(res, 200, {
        tickets: tickets
          .filter((ticket) => ticket.customerAccountId === account.id)
          .map(safeTicket)
      });
    }

    const customerQrMatch = pathname.match(/^\/api\/customer\/tickets\/([0-9a-f-]{36})\/qr$/i);
    if (customerQrMatch && method === 'GET') {
      const account = await authenticatedAccount(req);
      if (!account) return jsonResponse(res, 401, { error: 'Sign in to view your ticket.' });
      const ticket = (await loadTickets()).find((item) =>
        item.id === customerQrMatch[1] && item.customerAccountId === account.id);
      if (!ticket) return jsonResponse(res, 404, { error: 'Ticket not found.' });
      if (ticket.status !== 'approved' && ticket.status !== 'used') {
        return jsonResponse(res, 409, { error: 'Your QR code will be available after your request is approved.' });
      }
      const dataUrl = await QRCode.toDataURL(ticket.id, { errorCorrectionLevel: 'M', margin: 2, width: 300 });
      return jsonResponse(res, 200, { ticket: safeTicket(ticket), dataUrl });
    }

    if (pathname === '/api/requests' && method === 'POST') {
      if (!isSameOrigin(req)) return jsonResponse(res, 403, { error: 'Cross-origin requests are not allowed.' });
      const account = await authenticatedAccount(req);
      if (!account) return jsonResponse(res, 401, { error: 'Sign in before submitting your payment details.' });
      const body = await readJsonBody(req);
      const customerName = typeof body.customerName === 'string' ? body.customerName.trim() : '';
      const whatsappNumber = typeof body.whatsappNumber === 'string' ? body.whatsappNumber.trim() : '';
      const paymentReference = typeof body.paymentReference === 'string' ? body.paymentReference.trim() : '';
      if (!supabaseUrl || !supabaseServiceRoleKey) {
        return jsonResponse(res, 503, { error: 'Payment submissions are temporarily unavailable because Supabase is not configured.' });
      }
      if (customerName.length < 2 || customerName.length > 120) {
        return jsonResponse(res, 400, { error: 'Enter a customer name between 2 and 120 characters.' });
      }
      if (!validWhatsAppNumber(whatsappNumber)) {
        return jsonResponse(res, 400, { error: 'Enter a valid WhatsApp phone number with 7 to 15 digits.' });
      }
      if (paymentReference.length < 1 || paymentReference.length > 100) {
        return jsonResponse(res, 400, { error: 'Enter a payment transaction number between 1 and 100 characters.' });
      }
      let supabaseResponse;
      try {
        const endpoint = new URL(`/rest/v1/${encodeURIComponent(SUPABASE_PAYMENTS_TABLE)}`, supabaseUrl);
        supabaseResponse = await fetch(endpoint, {
          method: 'POST',
          headers: {
            apikey: supabaseServiceRoleKey,
            Authorization: `Bearer ${supabaseServiceRoleKey}`,
            'Content-Type': 'application/json',
            Prefer: 'return=minimal'
          },
          body: JSON.stringify({
            PAYMENT_NUMBER: paymentReference,
            PAYER_NAME: customerName,
            'NAME OF CUSTOMER': customerName,
            'WHATSAPP NUMBER': whatsappNumber,
            STATUS: 'pending'
          }),
          signal: AbortSignal.timeout(10000)
        });
      } catch (error) {
        console.error('Supabase payment insert failed:', error);
        return jsonResponse(res, 502, { error: 'We could not save your payment request. Please try again.' });
      }
      if (!supabaseResponse.ok) {
        const details = await supabaseResponse.text();
        console.error(`Supabase payment insert returned ${supabaseResponse.status}: ${details}`);
        return jsonResponse(res, 502, { error: 'We could not save your payment request. Please try again.' });
      }
      const ticket = await updateTickets((tickets) => {
        const now = new Date().toISOString();
        const request = {
          id: randomUUID(),
          customerAccountId: account.id,
          customerName,
          whatsappNumber,
          paymentReference,
          source: 'request',
          status: 'pending',
          createdAt: now,
          updatedAt: now,
          history: [{ action: 'request_submitted', actor: 'customer', at: now }]
        };
        tickets.push(request);
        return safeTicket(request);
      });
      return jsonResponse(res, 201, { ticket });
    }

    if (!pathname.startsWith('/api/')) return jsonResponse(res, 404, { error: 'Not found.' });
    if (!await requireAdmin(req, res)) return;

    if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(method) && !isSameOrigin(req)) {
      return jsonResponse(res, 403, { error: 'Cross-origin requests are not allowed.' });
    }

    if (pathname === '/api/tickets' && method === 'GET') {
      const tickets = await loadTickets();
      return jsonResponse(res, 200, { tickets: tickets.map(safeTicket) });
    }

    if (pathname === '/api/tickets' && method === 'POST') {
      const body = await readJsonBody(req);
      const customerName = typeof body.customerName === 'string' ? body.customerName.trim() : '';
      const whatsappNumber = typeof body.whatsappNumber === 'string' ? body.whatsappNumber.trim() : '';
      if (customerName.length < 2 || customerName.length > 120) {
        return jsonResponse(res, 400, { error: 'Enter a customer name between 2 and 120 characters.' });
      }
      if (!validWhatsAppNumber(whatsappNumber)) {
        return jsonResponse(res, 400, { error: 'Enter a valid WhatsApp phone number with 7 to 15 digits.' });
      }
      const ticket = await updateTickets((tickets) => {
        const now = new Date().toISOString();
        const created = {
          id: randomUUID(),
          customerName,
          whatsappNumber,
          source: 'admin',
          status: 'approved',
          createdAt: now,
          updatedAt: now,
          history: [{ action: 'ticket_created', actor: 'admin', at: now }]
        };
        tickets.push(created);
        return safeTicket(created);
      });
      return jsonResponse(res, 201, { ticket });
    }

    const requestMatch = pathname.match(/^\/api\/requests\/([0-9a-f-]{36})$/i);
    if (requestMatch && method === 'PATCH') {
      const body = await readJsonBody(req);
      if (body.decision !== 'approve' && body.decision !== 'deny') {
        return jsonResponse(res, 400, { error: 'Decision must be approve or deny.' });
      }
      const result = await updateTickets((tickets) => {
        const ticket = tickets.find((item) => item.id === requestMatch[1] && item.source === 'request');
        if (!ticket) return { error: 'Request not found.', status: 404 };
        if (ticket.status !== 'pending') return { error: 'This request has already been reviewed.', status: 409 };
        ticket.status = body.decision === 'approve' ? 'approved' : 'denied';
        ticket.updatedAt = new Date().toISOString();
        ticket.reviewedAt = ticket.updatedAt;
        ticket.reviewedDecision = body.decision;
        recordEvent(ticket, body.decision === 'approve' ? 'request_approved' : 'request_denied', 'admin', ticket.updatedAt);
        return { ticket: safeTicket(ticket) };
      });
      return result.error
        ? jsonResponse(res, result.status, { error: result.error })
        : jsonResponse(res, 200, result);
    }

    const qrMatch = pathname.match(/^\/api\/tickets\/([0-9a-f-]{36})\/qr$/i);
    if (qrMatch && method === 'GET') {
      const ticket = (await loadTickets()).find((item) => item.id === qrMatch[1]);
      if (!ticket) return jsonResponse(res, 404, { error: 'Ticket not found.' });
      if (ticket.status !== 'approved' && ticket.status !== 'used') {
        return jsonResponse(res, 409, { error: 'A QR code is only available for approved tickets.' });
      }
      const dataUrl = await QRCode.toDataURL(ticket.id, { errorCorrectionLevel: 'M', margin: 2, width: 300 });
      return jsonResponse(res, 200, { ticket: safeTicket(ticket), dataUrl });
    }

    if (pathname === '/api/check-ins' && method === 'POST') {
      const body = await readJsonBody(req);
      const ticketId = typeof body.ticketId === 'string' ? body.ticketId.trim() : '';
      if (!/^[0-9a-f-]{36}$/i.test(ticketId)) return jsonResponse(res, 400, { error: 'QR code is not a valid ticket.' });
      const result = await updateTickets((tickets) => {
        const ticket = tickets.find((item) => item.id === ticketId);
        if (!ticket) return { error: 'Ticket not found.', status: 404 };
        if (ticket.status === 'used') return { error: 'This ticket has already been used.', status: 409 };
        if (ticket.status !== 'approved') return { error: 'This ticket is not approved.', status: 409 };
        ticket.status = 'used';
        ticket.updatedAt = new Date().toISOString();
        ticket.checkedInAt = ticket.updatedAt;
        recordEvent(ticket, 'ticket_checked_in', 'admin', ticket.checkedInAt);
        return { ticket: safeTicket(ticket) };
      });
      return result.error
        ? jsonResponse(res, result.status, { error: result.error })
        : jsonResponse(res, 200, result);
    }

    return jsonResponse(res, 404, { error: 'Not found.' });
  }

  return http.createServer((req, res) => {
    handler(req, res).catch((error) => {
      if (res.headersSent) return res.destroy(error);
      if (error.storageError) {
        console.error('Festival data persistence failed:', error);
        return jsonResponse(res, 503, {
          error: 'Supabase storage is unavailable. Apply the festival_app_state migration and verify the Supabase server credentials.'
        });
      }
      jsonResponse(res, error.status || 500, { error: error.status ? error.message : 'An internal server error occurred.' });
      if (!error.status) console.error(error);
    });
  });
}

if (require.main === module) {
  const dataStore = process.env.DATA_STORE || (process.env.RENDER ? 'supabase' : 'file');
  const dataFile = process.env.DATA_FILE || path.join(ROOT, 'data', 'tickets.json');
  const server = createServer({ dataStore, dataFile });
  const port = Number(process.env.PORT || 3000);
  server.listen(port, process.env.HOST || '0.0.0.0', () => {
    console.log(`GEN-Z Festival ticket server listening on port ${port}.`);
    console.log(dataStore === 'supabase'
      ? 'Ticket, account, and session data are stored in Supabase.'
      : `Ticket and account data files: ${dataFile} and ${dataFile}.accounts.json`);
  });
}

module.exports = { createServer };
