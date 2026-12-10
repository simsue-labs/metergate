// Minimal FurlPay sandbox client for the demo. No dependencies.
const BASE = process.env.FURLPAY_API_URL || 'https://furlpay.com';
const API_KEY = process.env.FURLPAY_API_KEY;
const VERSION = '2026-11';

async function call(path, { method = 'GET', body, idempotencyKey } = {}) {
  if (!API_KEY) throw new Error('FURLPAY_API_KEY is not set');
  const headers = {
    Authorization: `Bearer ${API_KEY}`,
    'FurlPay-Version': VERSION,
  };
  if (body) headers['content-type'] = 'application/json';
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok) {
    const err = new Error(`${method} ${path} -> ${res.status} ${json.error || json.code || ''}`);
    err.status = res.status;
    err.payload = json;
    throw err;
  }
  return json;
}

export const createKey = (label) =>
  fetch(`${BASE}/api/sandbox/keys`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label }),
  }).then((r) => r.json());

export const createCustomer = (payload) => call('/api/sandbox/customers', { method: 'POST', body: payload });
export const simulateKyb = (id, status = 'approved') =>
  call(`/api/sandbox/customers/${id}/simulate-kyb`, { method: 'POST', body: { status } });
export const createQuote = (payload) => call('/api/sandbox/quotes', { method: 'POST', body: payload });
export const createSettlement = (payload, idempotencyKey) =>
  call('/api/sandbox/settlements', { method: 'POST', body: payload, idempotencyKey });
export const simulateDeposit = (id, pendingApproval = false) =>
  call(`/api/sandbox/settlements/${id}/simulate-deposit`, { method: 'POST', body: { pendingApproval } });
export const getSettlement = async (id) => {
  const res = await call('/api/sandbox/settlements');
  const rows = res.data || res.settlements || [];
  const hit = rows.find((r) => r.id === id);
  if (!hit) {
    const err = new Error(`settlement ${id} not found`);
    err.status = 404;
    throw err;
  }
  return { settlement: hit };
};
export const listSettlements = () => call('/api/sandbox/settlements');
export const testWebhook = (type) =>
  call('/api/sandbox/webhooks/test', { method: 'POST', body: { type } });
