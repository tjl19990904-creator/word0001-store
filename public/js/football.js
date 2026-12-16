(function () {
  'use strict';
  var I = window.I18N || {};
  var CFG = window.FOOTBALL_CONFIG || {};
  var TOKEN_KEY = 'mir-web-anon-token-v1';

  function t(key, vars) {
    var v = I[key];
    if (v === undefined) return key;
    if (vars) Object.keys(vars).forEach(function (k) { v = String(v).split('{' + k + '}').join(vars[k]); });
    return v;
  }
  function el(id) { return document.getElementById(id); }
  function token() { try { return localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; } }
  function saveToken(v) { try { localStorage.setItem(TOKEN_KEY, v); } catch (e) {} }

  function api(path, body) {
    var opts = { credentials: 'same-origin', headers: { Accept: 'application/json' } };
    var tk = token(); if (tk) opts.headers['x-game-token'] = tk;
    if (body !== undefined) {
      opts.method = 'POST'; opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body);
    }
    return fetch(path, opts).then(function (r) { return r.json().then(function (d) { return { status: r.status, data: d }; }); });
  }

  function toast(msg) {
    var n = document.createElement('div'); n.className = 'fb-toast'; n.textContent = msg;
    document.body.appendChild(n); setTimeout(function () { n.remove(); }, 3500);
  }

  var club = null, pollTimer = null;

  function render() {
    if (!club) return;
    el('fb-overall').textContent = club.overall;
    el('fb-total').textContent = '$' + Number(club.totalRecharged).toFixed(2);
    el('fb-coins').textContent = club.coins;
    el('fb-squad').innerHTML = club.squad.map(function (p) {
      var attrs = Object.keys(p.attrs).map(function (a) {
        return '<span>' + t('football.attrs.' + a) + ' ' + p.attrs[a] + '</span>';
      }).join('');
      return '<div class="fb-player">' +
        '<span class="povr">' + p.overall + '</span>' +
        '<span class="pno">' + p.no + '</span>' +
        '<span class="pname">' + t('football.names.' + p.nameKey) + '</span>' +
        '<span class="ppos">' + t('football.positions.' + p.pos) + '</span>' +
        '<div class="fb-attrs">' + attrs + '</div></div>';
    }).join('');
    el('fb-tiers').innerHTML = club.tiers.map(function (x) {
      var label = x.upto === Infinity ? '∞' : '$' + x.upto;
      return '<span class="fb-tier">' + label + ' · +' + x.rate + '/$</span>';
    }).join('');
  }

  function loadState() {
    return api('/football/state').then(function (r) {
      if (!r.data.success) throw new Error(r.data.error || 'state error');
      club = r.data.club; render();
    });
  }

  // 首次进入：用匿名令牌自动登录（与游戏共用玩家身份）
  function boot() {
    api('/game/anonymous-login', { token: token() }).then(function (r) {
      if (!r.data.success) throw new Error('login');
      if (r.data.token) saveToken(r.data.token);
      return loadState();
    }).catch(function () { toast(t('football.recharge.failed')); });
  }

  function match() {
    api('/football/match', { opponent: el('fb-opponent').value }).then(function (r) {
      if (!r.data.success) return;
      var d = r.data;
      var res = d.win ? t('football.win') : (d.draw ? t('football.draw') : t('football.lose'));
      el('fb-match-result').textContent = d.opponent + '  ' + d.ourGoals + ' : ' + d.oppGoals + '  ' + res + '（' + d.ourOverall + ' vs ' + d.opponentOverall + '）';
    });
  }

  var lastOrder = null, payMethod = 'kkiapay';
  document.querySelectorAll('.fb-pay[data-pay]').forEach(function (b) {
    b.addEventListener('click', function () {
      if (b.disabled) return;
      payMethod = b.getAttribute('data-pay');
      document.querySelectorAll('.fb-pay[data-pay]').forEach(function (x) { x.classList.toggle('active', x === b); });
    });
  });

  function recharge() {
    var amount = String(el('fb-amount').value || '').trim();
    if (!amount || Number(amount) < 5) { toast(t('football.recharge.min')); return; }
    if (payMethod !== 'kkiapay') { toast(t('football.recharge.walletUnavailable')); return; }
    var btn = el('fb-btn-recharge'); btn.disabled = true;
    var status = el('fb-pay-status'); status.textContent = t('football.recharge.processing');
    api('/football/recharge', { amount: amount, requestId: 'fb-' + Date.now() + '-' + Math.random().toString(36).slice(2, 9) })
      .then(function (r) {
        btn.disabled = false;
        if (!r.data.success) throw new Error(r.data.error || 'order error');
        lastOrder = r.data.orderNumber;
        status.textContent = t('football.recharge.pending') + '（' + lastOrder + '）';
        // 打开 Kkiapay widget（页面内弹窗，Kkiapay 官方 SDK）
        if (typeof window.openKkiapayWidget === 'function') {
          window.openKkiapayWidget({
            amount: r.data.widget.amount,
            key: r.data.widget.key,
            sandbox: r.data.widget.sandbox,
            partnerId: r.data.widget.partnerId,
            data: r.data.widget.data,
            callback: ''
          });
        } else {
          toast('Kkiapay SDK 未加载');
        }
        startPoll();
      })
      .catch(function (e) { btn.disabled = false; status.textContent = e.message || t('football.recharge.failed'); });
  }

  function checkStatus() {
    if (!lastOrder) return;
    api('/football/recharge/status?orderNumber=' + encodeURIComponent(lastOrder)).then(function (r) {
      var st = el('fb-pay-status');
      if (!r.data.success) return;
      if (r.data.status === 'paid') {
        stopPoll(); st.textContent = t('football.recharge.success');
        loadState(); toast(t('football.recharge.success'));
      } else if (r.data.status === 'failed') {
        stopPoll(); st.textContent = t('football.recharge.failed');
      } else if (r.data.status === 'cancelled') {
        stopPoll(); st.textContent = t('football.recharge.cancelled');
      }
    }).catch(function () {});
  }
  function startPoll() { stopPoll(); pollTimer = setInterval(checkStatus, 4000); }
  function stopPoll() { if (pollTimer) clearInterval(pollTimer); pollTimer = null; }

  // Kkiapay 前端事件：成功后立即查状态（服务端仍以 webhook 复核为准）
  function bindKkiapayEvents() {
    try {
      if (typeof window.addSuccessListener === 'function') {
        window.addSuccessListener(function (resp) {
          var data = resp && resp.data ? resp.data : resp;
          // Kkiapay 成功回调的交易号字段名不固定，多重回退提取
          var txn = '';
          var pool = [data, data && data.data, data && data.stateData];
          for (var pi = 0; pi < pool.length && !txn; pi++) {
            var p = pool[pi];
            if (!p || typeof p !== 'object') continue;
            txn = p.transactionId || p.transaction_id || p.transactionid || p.txId ||
                  p.txnId || p.reference || p.id || '';
          }
          if (lastOrder) {
            el('fb-pay-status').textContent = t('football.recharge.success');
            // 主动让服务端确认并入账：把成功回调的完整数据交给服务端，
            // 由服务端提取交易号/卡号并自动标记已付款（不依赖 webhook 配置）。
            var payload = { orderNumber: lastOrder, transactionId: String(txn || ''), callbackData: data || {} };
            api('/football/recharge/confirm', payload)
              .then(function (r) { if (r.data && r.data.result === 'paid') loadState(); })
              .catch(function () {});
            // 兜底轮询：即便 confirm 暂时失败，也持续查状态直到服务端入账
            startPoll();
          }
        });
      }
      if (typeof window.addFailedListener === 'function') {
        window.addFailedListener(function () {
          el('fb-pay-status').textContent = t('football.recharge.failed');
        });
      }
    } catch (e) {}
  }

  el('fb-btn-match').addEventListener('click', match);
  el('fb-btn-recharge').addEventListener('click', recharge);
  el('fb-amount').addEventListener('input', function () {
    var n = Number(el('fb-amount').value) || 0;
    el('fb-xof').textContent = '≈ ' + Math.round(n * (CFG.usdToXof || 600)) + ' XOF';
  });

  boot();
  bindKkiapayEvents();
})();
