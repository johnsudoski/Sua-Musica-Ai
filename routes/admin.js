/**
 * Painel financeiro interno -- receita real (Postgres) x gasto de anúncios
 * (Meta Ads) x custo estimado de geração. Protegido por token simples
 * (não é um sistema de login completo, só evita acesso aberto ao público).
 */

const express = require('express');
const axios = require('axios');
const db = require('../services/db');

const router = express.Router();

// Campanhas Meta Ads da SuaMúsicaAI (ver agents/cargo/marketing/zeus/DNA-CONFIG.yaml)
const AD_ACCOUNT_ID = 'act_820433344203621';
const CAMPAIGN_IDS = [
  '120250763955750028', // original (InitiateCheckout) -- pausada
  '120250783068620028', // otimização Purchase -- ativa
];

// Cada prévia grátis custa uma geração, comprando ou não. Por isso o custo é
// contado por música gerada, não por venda. Em reais: kie ~0,35, apiframe ~0,60.
const CUSTO_MUSICA = Number(process.env.CUSTO_MUSICA_BRL || 0.60);

function checkAuth(req, res, next) {
  const token = req.query.token || req.headers['x-admin-token'];
  if (!process.env.ADMIN_TOKEN || token !== process.env.ADMIN_TOKEN) {
    return res.status(401).json({ error: 'Não autorizado.' });
  }
  next();
}

async function getAdSpend() {
  const token = process.env.META_ACCESS_TOKEN;
  if (!token) return { total: 0, byCampaign: [], error: 'META_ACCESS_TOKEN não configurado' };

  const since = new Date();
  since.setDate(since.getDate() - 30);
  const sinceStr = since.toISOString().slice(0, 10);
  const untilStr = new Date().toISOString().slice(0, 10);

  let total = 0;
  const byCampaign = [];
  for (const campaignId of CAMPAIGN_IDS) {
    try {
      const res = await axios.get(`https://graph.facebook.com/v20.0/${campaignId}/insights`, {
        params: {
          access_token: token,
          fields: 'spend,campaign_name',
          time_range: JSON.stringify({ since: sinceStr, until: untilStr }),
        },
        timeout: 10000,
      });
      const row = res.data?.data?.[0];
      const spend = parseFloat(row?.spend || 0);
      total += spend;
      byCampaign.push({ campaignId, name: row?.campaign_name || campaignId, spend });
    } catch (err) {
      byCampaign.push({ campaignId, error: err.message });
    }
  }
  return { total, byCampaign, periodDays: 30 };
}

// ─── GET /api/admin/finance?token=... ───
router.get('/finance', checkAuth, async (req, res) => {
  try {
    const [sales, dailySales, adSpend] = await Promise.all([
      db.getSalesSummary(),
      db.getDailySales(30),
      getAdSpend(),
    ]);

    // Custo estimado de geração (30 dias) baseado no que foi vendido
    const { rows: [g] } = await db.pool.query(`SELECT count(*)::int AS n FROM orders WHERE job_id IS NOT NULL AND created_at > now() - interval '30 days'`);
    const estimatedCost30d = g.n * CUSTO_MUSICA;

    const revenue30d = sales.dias30.totalCents / 100;
    const profit30d = revenue30d - adSpend.total - estimatedCost30d;

    res.json({
      sales,
      dailySales,
      adSpend,
      estimate: {
        estimatedGenerationCost30d: Number(estimatedCost30d.toFixed(2)),
        revenue30d: Number(revenue30d.toFixed(2)),
        adSpend30d: Number(adSpend.total.toFixed(2)),
        profit30d: Number(profit30d.toFixed(2)),
      },
    });
  } catch (err) {
    console.error('[admin/finance] Erro:', err.message);
    res.status(500).json({ error: 'Erro ao gerar painel financeiro.' });
  }
});

// ─── GET /api/admin/saude ─── o que precisa de atenção, sem dado de cliente
router.get('/saude', checkAuth, async (req, res) => {
  try {
    const q = t => db.pool.query(t).then(r => r.rows);
    const [pedidos, webhooks, pendentes] = await Promise.all([
      q(`SELECT status, count(*)::int AS n FROM orders WHERE created_at > now() - interval '7 days' GROUP BY status`),
      q(`SELECT status, count(*)::int AS n, max(criado_em) AS ultimo FROM webhook_eventos GROUP BY status`),
      q(`SELECT id, status, tentativas, erro, criado_em FROM webhook_eventos WHERE processado_em IS NULL ORDER BY id DESC LIMIT 20`),
    ]);
    res.json({ saldoGerador: await require('../services/musica').saldo(), pedidos7d: pedidos, webhooks, pendentes });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── POST /api/admin/reprocessar/:id ─── refaz um aviso (inclusive os de token trocado)
router.post('/reprocessar/:id', checkAuth, async (req, res) => {
  const { rowCount } = await db.pool.query(`UPDATE webhook_eventos SET processado_em = NULL, tentativas = 0, proxima_em = now(), status = COALESCE(payload->>'status', status) WHERE id = $1`, [Number(req.params.id) || 0]);
  if (rowCount) require('./webhook').processar(Number(req.params.id));
  res.json({ ok: !!rowCount });
});

module.exports = router;
