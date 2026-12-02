// ============================================================================
// GOESPAY payment adapter.
//
// GOESPAY (goespay.io) publishes no public API reference, so this adapter is
// deliberately provider-agnostic: every endpoint path, auth header and field
// name is configuration, not hard-coded. Two modes are supported:
//
//   link  – the merchant pastes a GOESPAY payment link; buyers are redirected to
//           it and the order stays pending until it is confirmed (webhook or
//           manual confirmation in the admin console). Works with no API key.
//   api   – server-to-server payment creation against GOESPAY's merchant API.
//           Fill base_url / create_path / api_key once the account is opened.
//
// Secrets live in the payment_accounts config row (server-side only) or in
// environment variables, and are never serialized to the browser.
// ============================================================================
const crypto = require('crypto');
const db = require('../db/init');

const DEFAULTS = {
  mode: 'link',
  currency: 'USD',
  base_url: '',
  create_path: '/v1/payments',
  api_key: '',
  merchant_id: '',
  webhook_secret: '',
  signature_header: 'x-goespay-signature',
  auth_header: 'Authorization',
  auth_scheme: 'Bearer',
  payment_link: '',
  return_path: '/payment/goespays/return',
  cancel_path: '/checkout'
};

function parseConfig(account) {
  if (!account) return { ...DEFAULTS };
  let config = {};
  if (typeof account.config === 'string') {
    try { config = JSON.parse(account.config || '{}'); } catch { config = {}; }
  } else if (account.config_data && typeof account.config_data === 'object') {
    config = account.config_data;
  }
  const merged = { ...DEFAULTS, ...config };
  // Environment overrides let production rotate credentials without a DB write.
  if (process.env.GOESPAY_API_KEY) merged.api_key = process.env.GOESPAY_API_KEY;
  if (process.env.GOESPAY_MERCHANT_ID) merged.merchant_id = process.env.GOESPAY_MERCHANT_ID;
  if (process.env.GOESPAY_WEBHOOK_SECRET) merged.webhook_secret = process.env.GOESPAY_WEBHOOK_SECRET;
  if (process.env.GOESPAY_BASE_URL) merged.base_url = process.env.GOESPAY_BASE_URL;
  return merged;
}

function getActiveAccount() {
  const accounts = db.findAll('payment_accounts')
    .filter(account => account.type === 'goespays' && account.status === 'active');
  if (!accounts.length) return null;
  accounts.sort((a, b) => {
    if (Number(b.is_default) !== Number(a.is_default)) return Number(b.is_default) - Number(a.is_default);
    return (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0);
  });
  return accounts[0];
}

function getGoesPayConfig(account) {
  return parseConfig(account || getActiveAccount());
}

function isConfigured(config) {
  if (!config) return false;
  if (config.mode === 'link') return Boolean(config.payment_link);
  return Boolean(config.base_url && config.api_key);
}

// Which provider should the checkout use right now?
// GOESPAY is priority 1; Stripe is only a fallback when it is still active.
function resolveCheckoutProvider() {
  const gpAccount = getActiveAccount();
  if (gpAccount) {
    const config = parseConfig(gpAccount);
    if (isConfigured(config)) return { provider: 'goespays', account: gpAccount, config };
    return { provider: 'goespays', account: gpAccount, config, unconfigured: true };
  }
  const stripeAccount = db.findAll('payment_accounts')
    .find(account => account.type === 'stripe' && account.status === 'active');
  if (stripeAccount) return { provider: 'stripe', account: stripeAccount, config: {} };
  return { provider: null };
}

function moneyToCents(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) return NaN;
  return Math.round((amount + Number.EPSILON) * 100);
}

function pickPaymentUrl(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const candidates = [
    payload.payment_url, payload.checkout_url, payload.url, payload.redirect_url,
    payload.data && payload.data.payment_url,
    payload.data && payload.data.checkout_url,
    payload.data && payload.data.url
  ];
  const found = candidates.find(value => typeof value === 'string' && /^https?:\/\//i.test(value));
  return found || '';
}

function pickPaymentId(payload) {
  if (!payload || typeof payload !== 'object') return '';
  return String(
    payload.id || payload.payment_id || payload.transaction_id ||
    (payload.data && (payload.data.id || payload.data.payment_id)) || ''
  );
}

async function createPayment({ order, amountCents, baseUrl, customerEmail, config }) {
  if (!config) throw new Error('GOESPAY is not configured.');
  const root = String(baseUrl || '').replace(/\/$/, '');

  if (config.mode === 'link') {
    if (!config.payment_link) {
      const error = new Error('GOESPAY payment link is not configured yet.');
      error.code = 'goespays_not_configured';
      throw error;
    }
    return {
      url: config.payment_link,
      reference: order.order_number,
      paymentId: '',
      mode: 'link'
    };
  }

  if (!config.base_url || !config.api_key) {
    const error = new Error('GOESPAY API credentials are not configured yet.');
    error.code = 'goespays_not_configured';
    throw error;
  }

  const endpoint = String(config.base_url).replace(/\/$/, '') + (config.create_path || DEFAULTS.create_path);
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json'
  };
  if (config.auth_header && config.api_key) {
    headers[config.auth_header] = config.auth_scheme
      ? `${config.auth_scheme} ${config.api_key}`
      : config.api_key;
  }
  if (config.merchant_id) headers['X-Merchant-Id'] = config.merchant_id;

  const body = {
    merchant_id: config.merchant_id || undefined,
    amount: amountCents,
    currency: String(config.currency || 'USD').toUpperCase(),
    reference: order.order_number,
    description: `Order ${order.order_number}`,
    customer_email: customerEmail || undefined,
    callback_url: `${root}/payment/goespays/webhook`,
    return_url: `${root}${config.return_path || DEFAULTS.return_path}?order=${encodeURIComponent(order.order_number)}`,
    cancel_url: `${root}${config.cancel_path || DEFAULTS.cancel_path}`,
    metadata: { order_id: String(order.id), order_number: order.order_number }
  };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    });
  } catch (error) {
    const wrapped = new Error('Could not reach GOESPAY. Please try again.');
    wrapped.code = 'goespays_unreachable';
    throw wrapped;
  } finally {
    clearTimeout(timeout);
  }

  const text = await response.text();
  let payload = {};
  try { payload = text ? JSON.parse(text) : {}; } catch { payload = {}; }

  if (!response.ok) {
    const message = (payload && (payload.message || payload.error)) || `GOESPAY rejected the request (HTTP ${response.status}).`;
    const error = new Error(String(message).slice(0, 300));
    error.code = 'goespays_api_error';
    throw error;
  }

  const url = pickPaymentUrl(payload);
  if (!url) {
    const error = new Error('GOESPAY did not return a payment URL.');
    error.code = 'goespays_no_url';
    throw error;
  }
  return { url, reference: order.order_number, paymentId: pickPaymentId(payload), mode: 'api' };
}

// Constant-time HMAC verification. `signature` may carry a "sha256=" prefix.
function verifyWebhookSignature(rawBody, signature, secret) {
  if (!secret || !signature || !rawBody) return false;
  const provided = String(signature).trim().replace(/^sha256=/i, '').toLowerCase();
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const PAID_STATES = ['paid', 'succeeded', 'success', 'completed', 'captured', 'approved'];
const FAILED_STATES = ['failed', 'declined', 'canceled', 'cancelled', 'expired', 'rejected'];

function normalizeStatus(payload) {
  const raw = String(
    (payload && (payload.status || payload.state || payload.event || payload.type)) || ''
  ).toLowerCase();
  if (PAID_STATES.includes(raw)) return 'paid';
  if (FAILED_STATES.includes(raw)) return 'failed';
  return 'pending';
}

function extractReference(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const nested = payload.data && typeof payload.data === 'object' ? payload.data : {};
  return String(
    payload.reference || payload.order_number || payload.orderNumber ||
    (payload.metadata && payload.metadata.order_number) ||
    nested.reference || nested.order_number || nested.orderNumber || ''
  );
}

// Explicit minor-unit fields win; a bare `amount` is treated as major units.
function extractAmountCents(payload) {
  if (!payload || typeof payload !== 'object') return NaN;
  const nested = payload.data && typeof payload.data === 'object' ? payload.data : {};
  const minor = payload.amount_minor ?? payload.amount_cents ??
    nested.amount_minor ?? nested.amount_cents;
  if (minor !== undefined && minor !== null && minor !== '') {
    const value = Number(minor);
    return Number.isFinite(value) ? Math.round(value) : NaN;
  }
  const major = payload.amount ?? payload.total ?? nested.amount ?? nested.total;
  if (major === undefined || major === null || major === '') return NaN;
  const value = Number(major);
  return Number.isFinite(value) ? Math.round(value * 100) : NaN;
}

module.exports = {
  DEFAULTS,
  parseConfig,
  getActiveAccount,
  getGoesPayConfig,
  isConfigured,
  resolveCheckoutProvider,
  createPayment,
  verifyWebhookSignature,
  normalizeStatus,
  extractReference,
  extractAmountCents,
  moneyToCents
};
