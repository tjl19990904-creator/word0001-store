// 游戏充值全局规则。服务端是唯一校验方，浏览器只做即时提示。
const MIN_RECHARGE_CENTS = 500;        // 最低 5.00 美元
// 仅用于技术防溢出/防滥用的上限（约 10 亿美元），业务上视为“上不封顶”。
const MAX_RECHARGE_CENTS = 100000000000;
const COINS_PER_DOLLAR = 10;           // 1 美元 = 10 元宝
const QUICK_AMOUNTS = [5, 10, 50, 100, 500]; // 快捷填入金额，非固定套餐

function parseAmountToCents(raw) {
  const text = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(text)) return null;
  const parts = text.split('.');
  const whole = Number(parts[0]);
  const frac = parts[1] ? Number((parts[1] + '00').slice(0, 2)) : 0;
  const cents = whole * 100 + frac;
  if (!Number.isSafeInteger(cents) || cents > MAX_RECHARGE_CENTS) return null;
  return cents;
}

function coinsForCents(cents) {
  return Math.round((Number(cents) || 0) / 100 * COINS_PER_DOLLAR);
}

module.exports = {
  MIN_RECHARGE_CENTS,
  MAX_RECHARGE_CENTS,
  COINS_PER_DOLLAR,
  QUICK_AMOUNTS,
  parseAmountToCents,
  coinsForCents
};
