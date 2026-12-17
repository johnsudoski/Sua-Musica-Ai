/**
 * Criação: história -> letra (grátis) -> aprovação -> música (prévia grátis).
 *   POST /api/letra                  escreve a letra
 *   POST /api/pedido/:id/ajustar     reescreve a letra com um pedido do cliente
 *   POST /api/pedido/:id/cantar      gera a música com a letra aprovada
 *   GET  /api/pedido/:id             situação do pedido
 *   GET  /api/pedido/:id/previa/:n   trecho grátis (n = 1 ou 2)
 */
const express = require('express');
const crypto = require('crypto');
const { escreverLetra, normaliza } = require('../services/lyrics');
const p = require('../services/pedidos');
const midia = require('../services/midia');

const router = express.Router();
const emailOk = e => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e || '');
const rota = f => (req, res) => f(req, res).catch(e => {
  console.error(`[${req.method} ${req.path}]`, e.message);
  if (!res.headersSent) res.status(500).json({ error: 'Não conseguimos agora. Sua história não foi perdida: tente de novo em instantes.' });
});

// Letras por conexão em 1 hora. Em memória basta: a letra é barata.
const usoLetra = new Map();
function muitasLetras(ip) {
  const agora = Date.now();
  const lista = (usoLetra.get(ip) || []).filter(t => agora - t < 3600e3);
  if (usoLetra.size > 5000) usoLetra.clear();
  if (lista.length >= Number(process.env.LIMITE_LETRAS_IP || 20)) return true;
  usoLetra.set(ip, [...lista, agora]);
  return false;
}

router.post('/letra', rota(async (req, res) => {
  const b = req.body || {};
  const email = String(b.email || '').toLowerCase().trim();
  const d = normaliza(b);
  if (!d.nomes.length) return res.status(400).json({ error: 'Diga pelo menos um nome.' });
  if (d.memoria.length < 20) return res.status(400).json({ error: 'Conte um pouco mais da história.' });
  if (!emailOk(email)) return res.status(400).json({ error: 'Confira o e-mail.' });
  if (muitasLetras(req.ip)) return res.status(429).json({ error: 'Muitas letras em pouco tempo. Espere alguns minutos.' });

  const l = await escreverLetra(b);
  if (l.recusa) return res.status(422).json({ error: 'Não podemos escrever essa letra. Conte a história de outro jeito.' });

  const orderId = crypto.randomUUID();
  const form = { ...d, nomeDestinatario: d.nomes.join(', '), emailEntrega: email, fbp: b.fbp || undefined, fbc: b.fbc || undefined };
  await p.q(`INSERT INTO orders (order_id, email, form_data, status, letra, titulo, ip_hash) VALUES ($1,$2,$3,'letra_pronta',$4,$5,$6)`,
    [orderId, email, JSON.stringify(form), l.letra, l.titulo, p.hashIp(req.ip)]);
  res.json({ orderId, titulo: l.titulo, letra: l.letra });
}));

router.post('/pedido/:id/ajustar', rota(async (req, res) => {
  const ajuste = String(req.body?.ajuste || '').trim();
  if (ajuste.length < 3) return res.status(400).json({ error: 'Diga o que quer mudar.' });
  if (muitasLetras(req.ip)) return res.status(429).json({ error: 'Muitas letras em pouco tempo. Espere alguns minutos.' });
  const [o] = await p.q(`UPDATE orders SET ajustes = ajustes + 1 WHERE order_id = $1 AND status = 'letra_pronta' AND ajustes < 4 RETURNING *`, [req.params.id]);
  if (!o) return res.status(409).json({ error: 'Você já usou os ajustes automáticos. Edite o texto direto na letra.' });
  const l = await escreverLetra(o.form_data, { ajuste, letraAnterior: req.body.letra || o.letra });
  if (l.recusa) return res.status(422).json({ error: 'Não podemos fazer essa mudança.' });
  await p.q('UPDATE orders SET letra = $2, titulo = $3, updated_at = now() WHERE order_id = $1', [o.order_id, l.letra, l.titulo]);
  res.json({ titulo: l.titulo, letra: l.letra });
}));

router.post('/pedido/:id/cantar', rota(async (req, res) => {
  const o = await p.obter(req.params.id);
  if (!o) return res.status(404).json({ error: 'Pedido não encontrado.' });
  if (!['letra_pronta', 'error'].includes(o.status)) return res.json({ status: o.status });
  const letra = String(req.body?.letra || o.letra).replace(/\r/g, '').trim().slice(0, 3000);
  if (letra.length < 100) return res.status(400).json({ error: 'A letra ficou curta demais para cantar.' });
  const limite = await p.limiteAtingido({ email: o.email, ipHash: o.ip_hash });
  if (limite) return res.status(429).json({ error: limite });
  try { await p.cantar(o, letra); }
  catch { return res.status(503).json({ error: 'A gravação está fora do ar neste momento. Sua letra está salva: volte por este mesmo aparelho e tente de novo.' }); }
  res.json({ status: 'generating_preview' });
}));

router.get('/pedido/:id', rota(async (req, res) => {
  let o = await p.obter(req.params.id);
  if (!o) return res.status(404).json({ error: 'Pedido não encontrado.' });
  o = await p.atualizar(o).catch(e => { console.warn('[pedido] consulta:', e.message); return o; });
  const pago = !!o.pago_em;
  res.set('Cache-Control', 'no-store').json({
    status: o.status, titulo: o.titulo, letra: o.letra, nome: p.nomeDe(o.form_data), email: o.email,
    ocasiao: o.form_data?.ocasiao, versoes: (o.faixas || []).length, pago, produto: o.produto,
    entrega: pago && o.entregue_em ? o.download_token : null,
  });
}));

router.get('/pedido/:id/previa/:n', rota(async (req, res) => {
  const o = await p.obter(req.params.id);
  const f = o && await p.previa(o, req.params.n === '2' ? 1 : 0);
  if (!f) return res.status(404).json({ error: 'Prévia não encontrada.' });
  res.set('Cache-Control', 'private, max-age=3600').type('audio/mpeg').sendFile(f);
}));

// Reenvia o link para o e-mail da compra. Não mostra nada na tela, para ninguém
// abrir a música dos outros só por saber o e-mail.
router.post('/reenviar', rota(async (req, res) => {
  const email = String(req.body?.email || '').toLowerCase().trim();
  if (emailOk(email) && !muitasLetras(`r${req.ip}`)) {
    const linhas = await p.q(`SELECT * FROM orders WHERE email = $1 AND status = 'complete' AND entregue_em IS NOT NULL ORDER BY entregue_em DESC LIMIT 5`, [email]);
    for (const o of linhas) if (await midia.obter(o.download_token)) await require('../services/email').sendPedidoPronto({ to: email, nome: p.nomeDe(o.form_data), token: o.download_token, kit: o.produto === 'kit' });
  }
  res.json({ ok: true });
}));

module.exports = router;
