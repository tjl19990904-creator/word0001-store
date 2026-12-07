// ============================================================================
// GOESPAY checkout routes.
//
//   POST /payment/checkout/start      – single entry point used by the checkout
//                                       page; routes to the highest-priority
//                                       configured provider (GOESPAY first).
//   POST /payment/goespays/create     – GOESPAY-specific start (kept for direct
//                                       links / admin tooling).
//   POST /payment/goespays/webhook    – signed payment notification.
//   GET  /payment/goespays/return     – buyer return page (verifies + shows).
// ============================================================================
const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const db = require('../db/init');
const auth = require('../lib/auth');
const gp = require('../lib/goespays');
const ps = require('../lib/payment-status');
const renderPage = require('../lib/render');

// Reuse the exact same server-side order pipeline as the Stripe flow.
const stripeRoutes = require('./stripe');

function badRequest(message) {
  const error = new Error(message);
  error.isClientError = true;
  return error;
}

function createGoesPayOrder(req) {
  const details = stripeRoutes.validateCheckoutDetails(req.body || {}, req.t);
  const settings = stripeRoutes.getSettings();
  const pricing = stripeRoutes.getRequestCartPricing(req, settings);
  const account = gp.getActiveAccount();
  if (!account) throw badRequest('GOESPAY is not configured yet.');

  const customer = auth.getCustomer(req) || (details.email
    ? auth.findOrCreateCustomer({ email: details.email, firstName: details.firstName, lastName: details.lastName })
    : null);
  const walletPreference = stripeRoutes.normalizeWalletPreference(req.body && req.body.walletPreference);

  // createOrder expects a Stripe-shaped account for payment_account_id only.
  const created = stripeRoutes.createOrder(details, pricing, account, customer, walletPreference);
  auth.markLastOrder(req, created.orderId);
  db.update('orders', created.orderId, {
    payment_method: 'goespays',
    payment_status: 'pending'
  });
  return {
    order: db.findOne('orders', { id: created.orderId }),
    amountCents: pricing.totalCents,
    customerEmail: details.email || (customer && customer.email) || ''
  };
}

async function startGoesPay(req, res) {
  const config = gp.getGoesPayConfig();
  if (!gp.isConfigured(config)) {
    return res.status(503).json({
      success: false,
      error: 'GOESPAY 收款通道尚未配置完成，请联系商家。'
    });
  }

  let orderId = null;
  try {
    const built = createGoesPayOrder(req);
    orderId = built.order.id;
    const result = await gp.createPayment({
      order: built.order,
      amountCents: built.amountCents,
      baseUrl: ps.getBaseUrl(req),
      customerEmail: built.customerEmail,
      config
    });

    db.update('orders', orderId, {
      goespay_reference: result.reference || built.order.order_number,
      goespay_payment_id: result.paymentId || '',
      goespay_mode: result.mode,
      transaction_id: result.paymentId || ''
    });

    return res.json({ success: true, provider: 'goespays', url: result.url });
  } catch (error) {
    // Never leave an orphan pending order behind if the gateway refused.
    if (orderId) {
      const items = db.findAll('order_items', { where: { order_id: orderId } });
      items.forEach(item => db.delete('order_items', item.id));
      const shipments = db.findAll('shipments', { where: { order_id: orderId } });
      shipments.forEach(shipment => db.delete('shipments', shipment.id));
      db.delete('orders', orderId);
    }
    const message = error && error.isClientError
      ? error.message
      : (error && error.code === 'goespays_not_configured'
        ? 'GOESPAY 收款通道尚未配置完成，请联系商家。'
        : (error && error.message) || '支付启动失败，请稍后重试。');
    return res.status(502).json({ success: false, error: message });
  }
}

// Single entry point for the checkout page.
router.post('/checkout/start', async (req, res) => {
  const resolved = gp.resolveCheckoutProvider();
  if (resolved.provider === 'goespays') return startGoesPay(req, res);
  if (resolved.provider === 'stripe') {
    return res.status(409).json({
      success: false,
      error: '当前仅配置了备用通道，请使用信用卡支付入口。'
    });
  }
  return res.status(503).json({ success: false, error: '暂未配置可用的收款通道。' });
});

router.post('/goespays/create', async (req, res) => startGoesPay(req, res));

// ---------------------------------------------------------------------------
// Webhook: HMAC-SHA256 over the raw body. GOESPAY must be configured with the
// same shared secret; unsigned or mismatched requests are rejected outright.
// ---------------------------------------------------------------------------
router.post('/goespays/webhook', (req, res) => {
  const config = gp.getGoesPayConfig();
  if (!config.webhook_secret) {
    return res.status(503).send('GOESPAY webhook secret is not configured.');
  }

  // server.js stores the untouched body on req.rawBody for this route so the
  // HMAC is computed over exactly what GOESPAY signed.
  const rawBody = req.rawBody
    ? req.rawBody.toString('utf8')
    : (Buffer.isBuffer(req.body) ? req.body.toString('utf8') : (typeof req.body === 'string' ? req.body : ''));
  const signature = req.headers[String(config.signature_header || 'x-goespay-signature').toLowerCase()];
  if (!gp.verifyWebhookSignature(rawBody, signature, config.webhook_secret)) {
    return res.status(400).send('Invalid signature.');
  }

  let payload = {};
  try { payload = JSON.parse(rawBody || '{}'); } catch { return res.status(400).send('Invalid payload.'); }

  const eventId = String(payload.event_id || payload.id || '') || crypto
    .createHash('sha256').update(rawBody).digest('hex');
  if (db.findOne('payment_events', { event_id: 'gp_' + eventId })) {
    return res.json({ received: true, duplicate: true });
  }

  const reference = gp.extractReference(payload);
  const order = reference
    ? db.findOne('orders', { order_number: reference }) ||
      db.findOne('orders', { goespay_reference: reference })
    : null;

  if (order) {
    const status = gp.normalizeStatus(payload);
    const paidCents = gp.extractAmountCents(payload);
    const expectedCents = ps.moneyToCents(order.total);

    if (status === 'paid') {
      if (Number.isFinite(paidCents) && paidCents !== expectedCents) {
        console.error('GOESPAY webhook amount mismatch for order', order.order_number);
        return res.status(400).send('Amount does not match the order.');
      }
      if (order.payment_status !== 'paid') {
        db.update('orders', order.id, {
          payment_status: 'paid',
          status: order.status === 'pending' ? 'processing' : order.status,
          transaction_id: String(payload.transaction_id || payload.payment_id || payload.id || order.transaction_id || ''),
          paid_at: new Date().toISOString(),
          payment_method_type: String(payload.payment_method || payload.method || 'card').toLowerCase().slice(0, 40),
          payment_failure_code: '',
          payment_failure_decline_code: '',
          payment_failure_message: '',
          payment_failure_type: '',
          payment_failure_at: null,
          payment_failure_source: ''
        });
        // 游戏充值订单：webhook 确认到账后同步给玩家加元宝（幂等）
        const { creditRechargeOrder } = require('../lib/recharge-credit');
        creditRechargeOrder(db.findOne('orders', { id: order.id }));
      }
    } else if (status === 'failed' && order.payment_status !== 'paid') {
      db.update('orders', order.id, {
        payment_status: 'failed',
        payment_failure_code: String(payload.failure_code || payload.code || 'goespays_failed').slice(0, 120),
        payment_failure_message: String(payload.message || payload.reason || 'GOESPAY reported a failed payment.').slice(0, 500),
        payment_failure_type: 'goespays',
        payment_failure_at: new Date().toISOString(),
        payment_failure_source: 'goespays-webhook'
      });
    }
  }

  db.insert('payment_events', { event_id: 'gp_' + eventId, event_type: String(payload.event || payload.type || 'goespays'), provider: 'goespays' });
  return res.json({ received: true });
});

router.get('/goespays/return', (req, res) => {
  const orderNumber = String(req.query.order || '').trim();
  const order = orderNumber ? db.findOne('orders', { order_number: orderNumber }) : null;
  const orderItems = order ? db.findAll('order_items', { where: { order_id: order.id } }) : [];
  res.status(order && order.payment_status === 'paid' ? 200 : 202);
  return renderPage(res, 'payment-success.html', {
    order,
    orderItems,
    isPaid: Boolean(order && order.payment_status === 'paid')
  });
});

module.exports = router;
