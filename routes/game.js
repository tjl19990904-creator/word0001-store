// ============================================================================
// 传奇单机版 · 游戏页与模拟充值
//   GET  /            游戏主页
//   POST /game/recharge  模拟支付：服务端按套餐定价、落库充值订单、直接到账
//   GET  /game/orders    按玩家名返回其充值订单（供游戏内“我的充值记录”）
// ============================================================================
const express = require('express');
const crypto = require('crypto');
const db = require('../db/init');
const renderPage = require('../lib/render');
const { PACKAGES, findPackage, coinsFor } = require('../lib/game-packages');

const router = express.Router();

const PAY_METHODS = ['wechat', 'alipay', 'card'];
const PAY_METHOD_NAMES = { wechat: '微信支付（模拟）', alipay: '支付宝（模拟）', card: '银行卡（模拟）' };

// 游戏首页（挂在 store 路由之前，覆盖原商城首页）
router.get('/', (req, res) => {
  renderPage(res, 'game.html', { packages: PACKAGES, pageTitle: '传奇单机版' });
});

// 充值：金额与元宝数完全由服务端套餐表决定，不信任浏览器输入。
router.post('/game/recharge', (req, res) => {
  const body = req.body || {};
  const pkg = findPackage(body.packageId);
  if (!pkg) return res.status(400).json({ success: false, error: '所选充值套餐不存在。' });

  const requestId = String(body.requestId || '').trim().slice(0, 120);
  if (!/^[A-Za-z0-9_-]{8,120}$/.test(requestId)) {
    return res.status(400).json({ success: false, error: '充值请求标识无效。' });
  }

  // 幂等：同一 requestId 重复提交只返回第一张订单，避免双击产生重复充值。
  const existing = db.findOne('orders', { recharge_request_id: requestId });
  if (existing) {
    return res.json({
      success: true,
      duplicate: true,
      orderNumber: existing.order_number,
      packageName: existing.recharge_package_name || pkg.name,
      coins: Number(existing.recharge_coins) || 0,
      total: Number(existing.total) || 0,
      status: existing.payment_status
    });
  }

  const playerName = String(body.playerName || '').trim().slice(0, 60) || '无名战士';
  const payMethod = PAY_METHODS.includes(body.payMethod) ? body.payMethod : 'wechat';
  const coins = coinsFor(pkg);
  const amount = Number(pkg.amount);
  const now = new Date();
  const orderNumber = 'RC-' + now.getTime() + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  const transactionId = 'SIM-' + crypto.randomBytes(8).toString('hex').toUpperCase();

  const orderResult = db.insert('orders', {
    order_number: orderNumber,
    customer_id: null,
    customer_email: '',
    customer_name: playerName,
    shipping_address: '',
    shipping_city: '',
    shipping_state: '',
    shipping_zip: '',
    shipping_country: '',
    shipping_method: '',
    shipping_cost: 0,
    subtotal: amount,
    tax: 0,
    total: amount,
    status: 'completed',
    payment_status: 'paid',
    payment_method: PAY_METHOD_NAMES[payMethod],
    payment_account_id: null,
    notes: '传奇单机版游戏内模拟充值，无真实资金划转。',
    transaction_id: transactionId,
    paid_at: now.toISOString(),
    order_type: 'recharge',
    recharge_request_id: requestId,
    recharge_package_id: pkg.id,
    recharge_package_name: pkg.name,
    recharge_coins: coins,
    recharge_pay_method: payMethod,
    recharge_player_name: playerName
  });

  db.insert('order_items', {
    order_id: orderResult.lastInsertRowid,
    product_id: null,
    product_name: pkg.name + '（' + coins + ' 元宝）',
    product_image: '',
    price: amount,
    quantity: 1,
    total: amount
  });

  // 游戏后台通过订单轮询即可看到新订单，无需额外推送。
  return res.json({
    success: true,
    duplicate: false,
    orderNumber,
    packageName: pkg.name,
    coins,
    total: amount,
    status: 'paid'
  });
});

// 游戏内“我的充值记录”。按玩家名精确匹配，且只返回模拟充值订单。
router.get('/game/orders', (req, res) => {
  const player = String(req.query.player || '').trim().slice(0, 60);
  const orders = db.findAll('orders', { where: { order_type: 'recharge' } })
    .filter(order => player && String(order.recharge_player_name || order.customer_name || '') === player)
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .slice(0, 20)
    .map(order => ({
      orderNumber: order.order_number,
      packageName: order.recharge_package_name || '',
      total: Number(order.total) || 0,
      coins: Number(order.recharge_coins) || 0,
      createdAt: order.created_at,
      status: order.payment_status
    }));
  res.set('Cache-Control', 'no-store');
  return res.json({ orders });
});

module.exports = router;
