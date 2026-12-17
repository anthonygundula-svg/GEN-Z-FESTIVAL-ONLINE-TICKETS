const panels = document.querySelectorAll('.panel');
const tabs = document.querySelectorAll('.tab');
const globalStatus = document.getElementById('global-status');
const qrDialog = document.getElementById('qr-dialog');
let cameraStream;
let scanActive = false;
let lastScannedValue = '';
let downloadableTicket;

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers }
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `Request failed (${response.status}).`);
  return result;
}

function setGlobalStatus(message, isError = false) {
  globalStatus.textContent = message;
  globalStatus.style.color = isError ? 'var(--pink)' : 'var(--lime)';
}

function dateLabel(value) {
  return new Date(value).toLocaleString();
}

function addCell(row, value) {
  const cell = document.createElement('td');
  cell.textContent = value;
  row.append(cell);
  return cell;
}

function addBadge(cell, status) {
  const badge = document.createElement('span');
  badge.className = `badge ${status}`;
  badge.textContent = status;
  cell.replaceChildren(badge);
}

function actionButton(label, action, id, secondary = false) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = secondary ? 'button secondary' : 'button';
  button.textContent = label;
  button.dataset.action = action;
  button.dataset.id = id;
  return button;
}

async function loadTickets() {
  const { tickets } = await api('/api/tickets');
  const requests = tickets.filter((ticket) => ticket.source === 'request');
  const requestBody = document.getElementById('requests-list');
  const ticketBody = document.getElementById('tickets-list');
  requestBody.replaceChildren();
  ticketBody.replaceChildren();
  document.getElementById('pending-count').textContent = String(requests.filter((item) => item.status === 'pending').length);
  document.getElementById('requests-empty').hidden = requests.length > 0;
  document.getElementById('tickets-empty').hidden = tickets.length > 0;

  for (const ticket of requests) {
    const row = document.createElement('tr');
    addCell(row, ticket.customerName);
    addCell(row, ticket.whatsappNumber || '—');
    addCell(row, ticket.paymentReference || '—');
    addCell(row, dateLabel(ticket.createdAt));
    addBadge(addCell(row, ''), ticket.status);
    const actions = document.createElement('td');
    actions.className = 'row-actions';
    if (ticket.status === 'pending') {
      actions.append(actionButton('Approve', 'approve', ticket.id), actionButton('Deny', 'deny', ticket.id, true));
    } else if (ticket.qrCode) {
      actions.append(actionButton('View QR', 'view-qr', ticket.id, true));
    } else {
      actions.textContent = '—';
    }
    row.append(actions);
    requestBody.append(row);
  }

  for (const ticket of tickets) {
    const row = document.createElement('tr');
    addCell(row, ticket.customerName);
    addCell(row, ticket.whatsappNumber || '—');
    addCell(row, dateLabel(ticket.createdAt));
    addBadge(addCell(row, ''), ticket.status);
    const actions = document.createElement('td');
    if (ticket.qrCode) actions.append(actionButton('View QR', 'view-qr', ticket.id, true));
    else actions.textContent = '—';
    row.append(actions);
    ticketBody.append(row);
  }
}

async function showQr(id) {
  const { ticket, dataUrl } = await api(`/api/tickets/${encodeURIComponent(id)}/qr`);
  const approved = ticket.status === 'approved' || ticket.status === 'used';
  document.getElementById('qr-confirmation').textContent = approved
    ? 'Payment confirmed'
    : ticket.status === 'pending' ? 'Payment under review' : 'Payment not approved';
  document.getElementById('qr-greeting').textContent = `Hello ${ticket.customerName}, your ticket ${approved ? 'is ready' : 'request is being processed'}.`;
  document.getElementById('qr-reference').textContent = ticket.id.toUpperCase();
  document.getElementById('qr-whatsapp').textContent = ticket.whatsappNumber || '—';
  document.getElementById('qr-amount-label').textContent = approved ? 'Amount paid' : 'Ticket price';
  document.getElementById('qr-amount').textContent = `TZS ${ticket.priceTzs.toLocaleString('en-US')}`;
  const image = document.getElementById('qr-image');
  image.src = dataUrl;
  image.alt = `Ticket QR code for ${ticket.customerName}`;
  downloadableTicket = { ticket, dataUrl };
  qrDialog.showModal();
}

function escapeXml(value) {
  return String(value).replace(/[<>&'"]/g, (character) => ({
    '<': '&lt;',
    '>': '&gt;',
    '&': '&amp;',
    "'": '&apos;',
    '"': '&quot;'
  })[character]);
}

function downloadTicket(ticket, qrDataUrl) {
  const customerName = escapeXml(ticket.customerName);
  const reference = escapeXml(ticket.id.toUpperCase());
  const approved = ticket.status === 'approved' || ticket.status === 'used';
  const confirmation = approved ? 'PAYMENT CONFIRMED' : 'PAYMENT UNDER REVIEW';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1160" viewBox="0 0 800 1160">
    <rect width="800" height="1160" fill="#090909"/>
    <rect x="28" y="24" width="744" height="1112" rx="34" fill="#171717" stroke="#ff3945" stroke-width="4"/>
    <text x="82" y="102" fill="#ff3945" font-family="Arial,sans-serif" font-size="26" font-weight="700" letter-spacing="8">GEN Z FESTIVAL</text>
    <text x="82" y="178" fill="#aaa0a2" font-family="Arial,sans-serif" font-size="19" font-weight="700" letter-spacing="5">${confirmation}</text>
    <text x="82" y="250" fill="#f8f5f5" font-family="Arial,sans-serif" font-size="54" font-weight="800">GEN Z FESTIVAL</text>
    <path d="M30 304H770" stroke="#ff3945" stroke-width="4"/>
    <text x="82" y="382" fill="#ff3945" font-family="Arial,sans-serif" font-size="20" font-weight="700" letter-spacing="4">ADMISSION TICKET</text>
    <text x="82" y="438" fill="#f8f5f5" font-family="Arial,sans-serif" font-size="30" textLength="636" lengthAdjust="spacingAndGlyphs">Hello ${customerName}, your ticket is ready.</text>
    <text x="82" y="520" fill="#aaa0a2" font-family="Arial,sans-serif" font-size="23">Booking reference</text>
    <text x="718" y="520" fill="#f8f5f5" font-family="Arial,sans-serif" font-size="18" text-anchor="end">${reference}</text>
    <path d="M82 544H718" stroke="#383838" stroke-width="2"/>
    <text x="82" y="598" fill="#aaa0a2" font-family="Arial,sans-serif" font-size="23">Ticket</text>
    <text x="718" y="598" fill="#f8f5f5" font-family="Arial,sans-serif" font-size="23" text-anchor="end">General admission</text>
    <path d="M82 622H718" stroke="#383838" stroke-width="2"/>
    <text x="82" y="676" fill="#aaa0a2" font-family="Arial,sans-serif" font-size="23">Admissions</text>
    <text x="718" y="676" fill="#f8f5f5" font-family="Arial,sans-serif" font-size="23" text-anchor="end">1</text>
    <path d="M82 700H718" stroke="#383838" stroke-width="2"/>
    <text x="82" y="754" fill="#aaa0a2" font-family="Arial,sans-serif" font-size="23">${approved ? 'Amount paid' : 'Ticket price'}</text>
    <text x="718" y="754" fill="#ff3945" font-family="Arial,sans-serif" font-size="26" font-weight="700" text-anchor="end">TZS ${Number(ticket.priceTzs).toLocaleString('en-US')}</text>
    <rect x="82" y="800" width="636" height="270" rx="20" fill="#0a0a0a" stroke="#ff3945" stroke-width="2" stroke-dasharray="8 8"/>
    <image x="232" y="820" width="336" height="230" href="${qrDataUrl}" preserveAspectRatio="xMidYMid meet"/>
    <text x="400" y="1102" fill="#aaa0a2" font-family="Arial,sans-serif" font-size="16" text-anchor="middle">Present this QR code at the festival entrance</text>
  </svg>`;
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `gen-z-festival-ticket-${ticket.id.slice(0, 8)}.svg`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

document.getElementById('download-ticket').addEventListener('click', () => {
  if (downloadableTicket) downloadTicket(downloadableTicket.ticket, downloadableTicket.dataUrl);
});

document.querySelectorAll('.refresh-button').forEach((button) => {
  button.addEventListener('click', () => loadTickets().catch((error) => setGlobalStatus(error.message, true)));
});

tabs.forEach((tab) => {
  tab.addEventListener('click', () => {
    tabs.forEach((item) => item.setAttribute('aria-selected', String(item === tab)));
    panels.forEach((panel) => { panel.hidden = panel.id !== tab.dataset.panel; });
    setGlobalStatus('');
    if (tab.dataset.panel === 'requests-panel' || tab.dataset.panel === 'tickets-panel') {
      loadTickets().catch((error) => setGlobalStatus(error.message, true));
    }
  });
});

document.getElementById('create-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  const status = document.getElementById('create-status');
  button.disabled = true;
  status.textContent = '';
  try {
    const formData = new FormData(form);
    const customerName = formData.get('customerName').trim();
    const whatsappNumber = formData.get('whatsappNumber').trim();
    const { ticket } = await api('/api/tickets', { method: 'POST', body: JSON.stringify({ customerName, whatsappNumber }) });
    form.reset();
    status.textContent = `Ticket created for ${ticket.customerName}.`;
    await loadTickets();
    await showQr(ticket.id);
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

document.querySelectorAll('tbody').forEach((body) => {
  body.addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    button.disabled = true;
    try {
      if (button.dataset.action === 'view-qr') {
        await showQr(button.dataset.id);
      } else {
        await api(`/api/requests/${encodeURIComponent(button.dataset.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ decision: button.dataset.action })
        });
        await loadTickets();
        setGlobalStatus(`Request ${button.dataset.action === 'approve' ? 'approved' : 'denied'}.`);
      }
    } catch (error) {
      setGlobalStatus(error.message, true);
    } finally {
      button.disabled = false;
    }
  });
});

async function checkIn(value) {
  const result = document.getElementById('scan-result');
  result.hidden = false;
  result.classList.remove('error');
  result.textContent = 'Checking ticket…';
  try {
    const { ticket } = await api('/api/check-ins', { method: 'POST', body: JSON.stringify({ ticketId: value }) });
    result.textContent = `Welcome, ${ticket.customerName}! Ticket checked in.`;
  } catch (error) {
    result.classList.add('error');
    result.textContent = error.message;
  }
}

function detectQrFromFrame(video, canvas, context) {
  const scale = Math.min(1, 960 / video.videoWidth, 720 / video.videoHeight);
  const width = Math.max(1, Math.round(video.videoWidth * scale));
  const height = Math.max(1, Math.round(video.videoHeight * scale));
  canvas.width = width;
  canvas.height = height;
  context.drawImage(video, 0, 0, width, height);
  const frame = context.getImageData(0, 0, width, height);
  return window.jsQR(frame.data, width, height, { inversionAttempts: 'dontInvert' })?.data?.trim() || '';
}

async function scanLoop(detector, video) {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { willReadFrequently: true });

  while (scanActive) {
    if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
      try {
        let value;
        if (detector) {
          try {
            const codes = await detector.detect(video);
            value = codes[0]?.rawValue?.trim() || '';
          } catch {
            detector = undefined;
            document.getElementById('scanner-hint').textContent = 'Using compatibility QR scanning for this camera.';
          }
        }
        if (!detector) value = detectQrFromFrame(video, canvas, context);
        if (value && value !== lastScannedValue) {
          lastScannedValue = value;
          await checkIn(value);
        } else if (!value) {
          lastScannedValue = '';
        }
      } catch {
        document.getElementById('scanner-hint').textContent = 'Could not read the camera frame. The camera is still on; try again or stop scanning.';
      }
    }
    await new Promise((resolve) => window.setTimeout(resolve, 250));
  }
}

document.getElementById('start-camera').addEventListener('click', async () => {
  const hint = document.getElementById('scanner-hint');
  let detector;
  try {
    if ('BarcodeDetector' in window) detector = new window.BarcodeDetector({ formats: ['qr_code'] });
  } catch {
    detector = undefined;
  }
  if (!detector && (typeof window.jsQR !== 'function' || !document.createElement('canvas').getContext('2d'))) {
    hint.textContent = 'QR scanning is unavailable in this browser. Try a current browser with camera support.';
    return;
  }

  const video = document.getElementById('camera');
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: 'environment' } });
    video.srcObject = cameraStream;
    await video.play();
    scanActive = true;
    lastScannedValue = '';
    document.getElementById('start-camera').disabled = true;
    document.getElementById('stop-camera').disabled = false;
    hint.textContent = 'Camera is live. Hold a ticket QR code in view; scanning continues after each check-in.';
    scanLoop(detector, video);
  } catch (error) {
    cameraStream?.getTracks().forEach((track) => track.stop());
    cameraStream = undefined;
    video.srcObject = null;
    hint.textContent = error.name === 'NotAllowedError'
      ? 'Camera access was denied. Allow camera access in your browser settings, then try again.'
      : `Unable to start the camera: ${error.message}`;
  }
});

document.getElementById('stop-camera').addEventListener('click', () => {
  scanActive = false;
  cameraStream?.getTracks().forEach((track) => track.stop());
  cameraStream = undefined;
  document.getElementById('camera').srcObject = null;
  document.getElementById('start-camera').disabled = false;
  document.getElementById('stop-camera').disabled = true;
  document.getElementById('scanner-hint').textContent = 'Camera stopped.';
});

loadTickets().catch((error) => setGlobalStatus(error.message, true));
