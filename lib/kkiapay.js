// ============================================================================
// Kkiapay 支付服务端封装
// - 公开密钥：可入库（前端 widget 用）
// - privatekey / secretkey / webhook secret：仅从环境变量读取，绝不入库
// - 环境：KKIAPAY_MODE=sandbox|live（默认 live）；sandbox 时 widget sandbox=true
// - 验签：webhook 头 x-kkiapay-secret 与配置 secret hash 定时比较
// - 服务端复核：用 @kkiapay-org/nodejs-sdk 的 k.verify(transactionId)
// ============================================================================
const crypto = require('crypto');
const db = require('../db/init');
const secrets = require('./secret-store');

const SDK_PACKAGE = '@kkiapay-org/nodejs-sdk';

function getMode() {
  const v = String(process.env.KKIAPAY_MODE || '').toLowerCase();
  return v === 'sandbox' || v === 'test' ? 'sandbox' : 'live';
}

function getConfig() {
  const account = db.findAll('payment_accounts').find(a => a.type === 'kkiapay' && a.status === 'active');
  let stored = {};
  if (account) {
    try { stored = typeof account.config === 'string' ? JSON.parse(account.config || '{}') : (account.config || {}); } catch { stored = {}; }
  }
  const mode = getMode();
  return {
    account,
    mode,
    sandbox: mode === 'sandbox',
    publicKey: process.env.KKIAPAY_PUBLIC_KEY || stored.public_key || '',
    privateKey: secrets.getSecret('kkiapay_private_key', 'KKIAPAY_PRIVATE_KEY'),
    secretKey: secrets.getSecret('kkiapay_secret_key', 'KKIAPAY_SECRET_KEY'),
    webhookSecret: process.env.KKIAPAY_WEBHOOK_SECRET || stored.webhook_secret || '',
    currency: stored.currency || 'XOF'
  };
}

// 私钥是否齐备（服务端验证需要 privatekey + secretkey）
function canVerifyServerSide(config) {
  return Boolean(config && config.privateKey && config.secretKey);
}

function timingSafeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

// 校验 webhook 来源：x-kkiapay-secret 必须等于后台配置的 secret hash
function verifyWebhookSecret(headerValue, config) {
  if (!config || !config.webhookSecret) return false;
  return timingSafeEqual(headerValue, config.webhookSecret);
}

// 用官方 Node SDK 复核交易状态；SDK 未安装或缺私钥时返回 null（由调用方决定降级）
async function verifyTransaction(transactionId) {
  const config = getConfig();
  if (!canVerifyServerSide(config)) return null;
  let sdk;
  try { sdk = require(SDK_PACKAGE); } catch (e) { return null; }
  const client = sdk.kkiapay({
    privatekey: config.privateKey,
    publickey: config.publicKey,
    secretkey: config.secretKey,
    sandbox: config.sandbox
  });
  try {
    const res = await client.verify(String(transactionId));
    return res || null;
  } catch (e) {
    return null;
  }
}

module.exports = {
  getMode, getConfig, canVerifyServerSide,
  verifyWebhookSecret, verifyTransaction,
  SDK_PACKAGE
};
