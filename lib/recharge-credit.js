// ============================================================================
// 游戏充值到账：把已付款的充值订单兑换为玩家元宝。
// 幂等：以订单上的 recharge_credited_at 标记为准，重复调用不会重复加元宝。
// 由后台「标记已付款」与 GOESPAY webhook 共同调用。
// ============================================================================
const db = require('../db/init');

function creditRechargeOrder(order) {
  if (!order || order.order_type !== 'recharge' || !order.recharge_player_id) return false;
  if (order.payment_status !== 'paid') return false;
  if (order.recharge_credited_at) return false; // 已到账，幂等返回

  const player = db.findOne('players', { id: order.recharge_player_id });
  if (!player) return false;

  const coins = Number(order.recharge_coins) || 0;
  const amount = Number(order.total) || 0;
  const now = new Date().toISOString();

  db.update('players', player.id, {
    coins: (Number(player.coins) || 0) + coins,
    total_recharged: (Number(player.total_recharged) || 0) + amount,
    recharge_credited_at: now,
    recharge_credited_order: order.order_number
  });
  // 在订单上打标记，防止二次到账
  db.update('orders', order.id, { recharge_credited_at: now });
  return true;
}

module.exports = { creditRechargeOrder };
