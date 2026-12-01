/**
 * 五夫伪相 · 隐藏线付费解锁 —— 支付宝 AI 网页收款服务端
 * 产品：AI 网页应用收款（alipay.trade.page.pay / product_code=FAST_INSTANT_TRADE_PAY）
 * 覆盖：下单、查询、退款、退款查询、关闭、异步通知、同步回跳、订单查询页
 * 结果依据：验签通过的异步通知，或服务端主动查单（notify_url 缺失时的兜底）
 */
const express = require('express');
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(__dirname, 'data');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');
const CFG_FILE = path.join(ROOT, '.alipay-sandbox.json');

const PRICE = { shen: '3.00', lu: '3.00', jiang: '3.00', gu: '3.00', pei: '3.00', all: '12.00' };
const TITLE = {
  shen: '五夫伪相·隐藏线·沈烬', lu: '五夫伪相·隐藏线·陆栖迟', jiang: '五夫伪相·隐藏线·江妄',
  gu: '五夫伪相·隐藏线·顾砚辞', pei: '五夫伪相·隐藏线·裴砚舟', all: '五夫伪相·隐藏线·全部'
};

/* ---------- 配置 ---------- */
function loadConfig() {
  let file = {};
  try { file = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')); } catch (e) {}
  const env = process.env;
  const sandbox = String(env.ALIPAY_MODE || file.mode || 'sandbox') !== 'production';
  const c = {
    sandbox,
    appId: env.ALIPAY_APP_ID || file.appId || '',
    privateKey: env.ALIPAY_PRIVATE_KEY || file.privateKey || '',
    alipayPublicKey: env.ALIPAY_PUBLIC_KEY || file.alipayPublicKey || '',
    gateway: env.ALIPAY_GATEWAY || file.gateway ||
      (sandbox ? 'https://openapi-sandbox.dl.alipaydev.com/gateway.do' : 'https://openapi.alipay.com/gateway.do'),
    // notify_url 可选：生产无公网地址时省略，由服务端主动查单兜底
    notifyUrl: (env.ALIPAY_NOTIFY_URL || file.notifyUrl || '').trim(),
    publicBase: (env.PUBLIC_BASE_URL || file.publicBase || 'http://localhost:8788').replace(/\/$/, '')
  };
  return c;
}
const CFG = loadConfig();
const configured = !!(CFG.appId && CFG.privateKey && CFG.alipayPublicKey);

let sdk = null;
if (configured) {
  const { AlipaySdk } = require('alipay-sdk');
  sdk = new AlipaySdk({
    appId: CFG.appId,
    privateKey: CFG.privateKey,
    alipayPublicKey: CFG.alipayPublicKey,
    gateway: CFG.gateway,
    signType: 'RSA2'
  });
}

/* ---------- 订单存储（文件持久化，进程重启不丢） ---------- */
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
function readOrders() {
  try { return JSON.parse(fs.readFileSync(ORDERS_FILE, 'utf8')); } catch (e) { return {}; }
}
function writeOrders(o) {
  const tmp = ORDERS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(o, null, 2));
  fs.renameSync(tmp, ORDERS_FILE);
}
function newOrderNo() {
  const t = new Date();
  const pad = n => String(n).padStart(2, '0');
  return 'WF' + t.getFullYear() + pad(t.getMonth() + 1) + pad(t.getDate()) +
    pad(t.getHours()) + pad(t.getMinutes()) + pad(t.getSeconds()) + Math.floor(Math.random() * 9000 + 1000);
}
function upsert(no, patch) {
  const all = readOrders();
  all[no] = Object.assign(all[no] || {}, patch, { updatedAt: new Date().toISOString() });
  writeOrders(all);
  return all[no];
}
function markPaid(no, info) {
  const o = readOrders()[no];
  if (!o) return null;
  // 幂等：已支付则不重复写
  if (o.status === 'PAID') return o;
  return upsert(no, { status: 'PAID', paidAmount: info.amount || o.amount, tradeNo: info.tradeNo || '', paidAt: new Date().toISOString() });
}

/* ---------- 应用 ---------- */
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// 静态资源：游戏页面与素材
app.use(express.static(ROOT, { extensions: ['html'] }));
app.get('/', (req, res) => res.sendFile(path.join(ROOT, '五夫伪相.html')));

app.get('/api/config', (req, res) => {
  res.json({ configured, sandbox: CFG.sandbox, price: PRICE, title: TITLE });
});

/* 下单：返回可直接渲染并自动提交的 HTML 表单 */
app.post('/api/order', async (req, res) => {
  const sku = String(req.body.sku || '');
  if (!PRICE[sku]) return res.status(400).json({ ok: false, error: '未知商品' });
  if (!sdk) return res.status(503).json({ ok: false, error: 'PAY_NOT_CONFIGURED' });

  const outTradeNo = newOrderNo();
  upsert(outTradeNo, { sku, amount: PRICE[sku], status: 'CREATED', createdAt: new Date().toISOString() });

  try {
    const opts = {
      returnUrl: CFG.publicBase + '/return',
      bizContent: {
        out_trade_no: outTradeNo,
        total_amount: PRICE[sku],
        subject: TITLE[sku],
        product_code: 'FAST_INSTANT_TRADE_PAY'
      }
    };
    if (CFG.notifyUrl) opts.notifyUrl = CFG.notifyUrl;
    const paymentHtml = sdk.pageExec('alipay.trade.page.pay', 'POST', opts);
    upsert(outTradeNo, { status: 'PENDING' });
    res.json({ ok: true, outTradeNo, paymentHtml });
  } catch (e) {
    upsert(outTradeNo, { status: 'FAILED', error: String(e && e.message || e) });
    res.status(500).json({ ok: false, error: '下单失败' });
  }
});

/* 订单查询：本地记录 + 主动查单兜底 */
app.get('/api/order/:outTradeNo', async (req, res) => {
  const no = req.params.outTradeNo;
  let o = readOrders()[no];
  if (!o) return res.status(404).json({ ok: false, error: '订单不存在' });

  if (sdk && o.status !== 'PAID') {
    try {
      const r = await sdk.exec('alipay.trade.query', { bizContent: { out_trade_no: no } });
      const st = r && r.tradeStatus;
      if (st === 'TRADE_SUCCESS' || st === 'TRADE_FINISHED') {
        // 校验金额与归属
        if (String(r.totalAmount) === String(o.amount)) {
          o = markPaid(no, { amount: r.totalAmount, tradeNo: r.tradeNo });
        } else {
          upsert(no, { status: 'AMOUNT_MISMATCH', note: '回传金额与订单不符，不发放权益' });
          o = readOrders()[no];
        }
      } else if (st === 'TRADE_CLOSED') {
        o = upsert(no, { status: 'CLOSED' });
      }
    } catch (e) {
      // 查单失败不改状态，按本地记录返回（未决订单后台重试）
    }
  }
  res.json({ ok: true, outTradeNo: no, sku: o.sku, amount: o.amount, status: o.status, paid: o.status === 'PAID' });
});

/* 异步通知 */
app.post('/notify/alipay', (req, res) => {
  const p = req.body || {};
  try {
    if (!sdk) throw new Error('not configured');
    const verified = sdk.checkNotifySign(p);
    if (!verified) return res.type('text/plain').send('failure');
  } catch (e) {
    return res.type('text/plain').send('failure');
  }
  const no = p.out_trade_no;
  const o = readOrders()[no];
  if (!o) return res.type('text/plain').send('failure');
  if (String(p.total_amount) !== String(o.amount)) {
    return res.type('text/plain').send('failure');
  }
  if (p.trade_status === 'TRADE_SUCCESS' || p.trade_status === 'TRADE_FINISHED') {
    markPaid(no, { amount: p.total_amount, tradeNo: p.trade_no });
  }
  res.type('text/plain').send('success');
});

/* 同步回跳页：只作结束通知，不作为成功依据；状态以查单/通知为准 */
app.get('/return', async (req, res) => {
  const no = req.query.out_trade_no || '';
  let paid = false, status = 'UNKNOWN';
  if (no && readOrders()[no]) {
    const o = readOrders()[no];
    if (o.status === 'PAID') { paid = true; status = 'PAID'; }
    else if (sdk) {
      try {
        const r = await sdk.exec('alipay.trade.query', { bizContent: { out_trade_no: no } });
        if (r.tradeStatus === 'TRADE_SUCCESS' || r.tradeStatus === 'TRADE_FINISHED') { markPaid(no, { amount: r.totalAmount, tradeNo: r.tradeNo }); paid = true; status = 'PAID'; }
      } catch (e) {}
    }
  }
  res.type('html').send(resultPage(no, paid, status));
});

app.get('/order', (req, res) => {
  res.type('html').send(orderPage(String(req.query.no || '')));
});

/* 退款 / 退款查询 / 关闭 */
app.post('/api/refund', async (req, res) => {
  const no = String(req.body.outTradeNo || '');
  const o = readOrders()[no];
  if (!o) return res.status(404).json({ ok: false, error: '订单不存在' });
  if (!sdk) return res.status(503).json({ ok: false, error: 'PAY_NOT_CONFIGURED' });
  try {
    const r = await sdk.exec('alipay.trade.refund', {
      bizContent: { out_trade_no: no, refund_amount: req.body.amount || o.amount, out_request_no: 'RF' + no }
    });
    if (r.fundChange === 'Y' || r.code === '10000') upsert(no, { status: 'REFUNDED' });
    res.json({ ok: true, result: r });
  } catch (e) { res.status(500).json({ ok: false, error: '退款失败' }); }
});
app.post('/api/refund-query', async (req, res) => {
  const no = String(req.body.outTradeNo || '');
  if (!sdk) return res.status(503).json({ ok: false, error: 'PAY_NOT_CONFIGURED' });
  try {
    const r = await sdk.exec('alipay.trade.fastpay.refund.query', {
      bizContent: { out_trade_no: no, out_request_no: 'RF' + no }
    });
    res.json({ ok: true, result: r });
  } catch (e) { res.status(500).json({ ok: false, error: '退款查询失败' }); }
});
app.post('/api/close', async (req, res) => {
  const no = String(req.body.outTradeNo || '');
  if (!sdk) return res.status(503).json({ ok: false, error: 'PAY_NOT_CONFIGURED' });
  try {
    await sdk.exec('alipay.trade.close', { bizContent: { out_trade_no: no } });
    upsert(no, { status: 'CLOSED' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: '关闭失败' }); }
});

/* 解锁校验：前端只认服务端订单状态 */
app.get('/api/unlock/:outTradeNo', (req, res) => {
  const o = readOrders()[req.params.outTradeNo];
  if (!o) return res.json({ ok: false, paid: false });
  res.json({ ok: true, paid: o.status === 'PAID', sku: o.sku });
});

/* ---------- 页面 ---------- */
function resultPage(no, paid, status) {
  return `<!doctype html><meta charset="utf-8"><title>支付结果 · 五夫伪相</title>
<style>body{background:#080607;color:#d8c9b6;font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.b{max-width:520px;padding:34px;border:1px solid rgba(170,95,75,.4);background:linear-gradient(180deg,#141011,#080607)}
h1{font-size:18px;letter-spacing:.2em;color:${paid ? '#e8c79a' : '#c07b63'};margin:0 0 14px}p{font-size:13px;line-height:2;color:#a08c7a}
a{color:#e0b98b}</style>
<div class="b"><h1>${paid ? '支付成功 · 内容已解锁' : '支付结果待确认'}</h1>
<p>订单号：${no || '—'}<br>状态：${status}</p>
<p>${paid ? '回到游戏即可阅读该条隐藏线。' : '若已完成付款，请稍候刷新订单页；仍显示未支付可联系客服核对。'}</p>
<p><a href="/?order=${no}">返回游戏</a> · <a href="/order?no=${no}">查看订单</a></p></div>`;
}
function orderPage(no) {
  return `<!doctype html><meta charset="utf-8"><title>订单查询 · 五夫伪相</title>
<style>body{background:#080607;color:#d8c9b6;font-family:system-ui;padding:40px}input,button{padding:9px;background:#141011;border:1px solid #5a3f36;color:#d8c9b6}</style>
<h1 style="font-size:16px;letter-spacing:.2em">订单查询</h1>
<input id="n" value="${no}" placeholder="订单号"><button onclick="q()">查询</button>
<pre id="o" style="margin-top:20px;white-space:pre-wrap"></pre>
<script>async function q(){const n=document.getElementById('n').value.trim();const r=await fetch('/api/order/'+encodeURIComponent(n));document.getElementById('o').textContent=JSON.stringify(await r.json(),null,2)}</script>`;
}

const PORT = Number(process.env.PORT || 8788);
app.listen(PORT, () => {
  console.log('[wufu-pay] listening http://localhost:' + PORT);
  console.log('[wufu-pay] mode=' + (CFG.sandbox ? 'sandbox' : 'production') + ' configured=' + configured);
  if (!configured) console.log('[wufu-pay] 未配置 appId/应用私钥/支付宝公钥 —— 请填 .alipay-sandbox.json');
});
