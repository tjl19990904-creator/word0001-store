// ============================================================================
// 匿名玩家令牌：免注册登录，同时保证身份不可伪造。
// 令牌格式 <playerId>.<hmac>，密钥来自 SESSION_SECRET（与会话同源）。
// 客户端只在 localStorage 保存令牌；服务端校验签名后才认领该玩家。
// 换浏览器 = 新玩家（符合"浏览器匿名ID"方案，余额不串号）。
// ============================================================================
const crypto = require('crypto');

const TOKEN_KEY = 'mir-web-anon-token-v1';

function secret() {
  return String(process.env.SESSION_SECRET || 'word0001-store-secret-key-2026');
}

function sign(playerId) {
  const id = String(playerId);
  return crypto.createHmac('sha256', secret()).update(id).digest('hex').slice(0, 32);
}

function issue(playerId) {
  return String(playerId) + '.' + sign(playerId);
}

function verify(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const id = parts[0];
  const sig = parts[1];
  if (!/^\d+$/.test(id)) return null;
  const expected = sign(id);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return Number(id);
}

module.exports = { TOKEN_KEY, issue, verify };
