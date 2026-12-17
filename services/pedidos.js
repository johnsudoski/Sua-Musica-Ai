/** Pedido da letra até a entrega. O Postgres é a fonte da verdade. */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const db = require('./db');
const musica = require('./musica');
const midia = require('./midia');
const emailService = require('./email');
const { trimToFile } = require('./trim');
const { normaliza } = require('./lyrics');
const { estiloDe } = require('./suno');
const { criarVideo } = require('./videoLetra');

const q = (t, v) => db.pool.query(t, v).then(r => r.rows);
const obter = async id => (/^[0-9a-f-]{36}$/i.test(id || '') ? (await q('SELECT * FROM orders WHERE order_id = $1', [id]))[0] : null) || null;
const nomeDe = f => { const n = normaliza(f).nomes; return f?.relacao === 'familia' && n.length > 2 ? 'sua família' : n.length > 1 ? `${n.slice(0, -1).join(', ')} e ${n.at(-1)}` : n[0] || 'você'; };

/** Limites para uma pessoa (ou robô) não queimar o crédito de todo mundo. */
async function limiteAtingido({ email, ipHash }) {
  const [r] = await q(
    `SELECT count(*) FILTER (WHERE email = $1)::int AS email, count(*) FILTER (WHERE ip_hash = $2)::int AS ip, count(*)::int AS total
     FROM orders WHERE musica_iniciada_em > now() - interval '24 hours'`, [email, ipHash]);
  if (r.email >= Number(process.env.LIMITE_MUSICAS_EMAIL || 2)) return 'Você já ouviu as prévias grátis de hoje. Finalize uma delas ou volte amanhã.';
  if (r.ip >= Number(process.env.LIMITE_MUSICAS_IP || 8)) return 'Muitas músicas foram criadas nesta conexão hoje. Tente amanhã ou use outra rede.';
  if (r.total >= Number(process.env.LIMITE_MUSICAS_DIA || 150)) { avisarDono('Limite diário de prévias atingido', `${r.total} prévias nas últimas 24h.`); return 'Chegamos ao limite de prévias de hoje. Sua letra ficou salva; volte amanhã cedo.'; }
  return null;
}

async function cantar(o, letra) {
  const d = normaliza(o.form_data);
  // Reserva antes de chamar o gerador: dois cliques seguidos não geram duas músicas.
  const [ok] = await q(`UPDATE orders SET status = 'generating_preview', letra = $2, musica_iniciada_em = now(), updated_at = now()
                        WHERE order_id = $1 AND status IN ('letra_pronta','error') RETURNING order_id`, [o.order_id, letra]);
  if (!ok) return;
  try {
    const job = await musica.iniciar({ letra, titulo: o.titulo || `Para ${d.nomes[0]}`, estilo: estiloDe(d), voz: d.voz });
    await q('UPDATE orders SET job_id = $2 WHERE order_id = $1', [o.order_id, job]);
  } catch (e) {
    await q(`UPDATE orders SET status = 'letra_pronta', musica_iniciada_em = NULL WHERE order_id = $1`, [o.order_id]);
    avisarDono(e.semCredito ? 'SEM CRÉDITO no gerador de música' : 'Gerador de música não iniciou', e.message);
    throw e;
  }
}

/** Uma consulta ao gerador; grava as faixas quando ficam prontas. */
async function atualizar(o) {
  if (o.status !== 'generating_preview' || !o.job_id) return o;
  const r = await musica.consultar(o.job_id);
  if (r.status === 'pronto') {
    const [novo] = await q(`UPDATE orders SET status = 'preview_ready', faixas = $2, updated_at = now() WHERE order_id = $1 AND status = 'generating_preview' RETURNING *`, [o.order_id, JSON.stringify(r.faixas.slice(0, 2))]);
    return novo || obter(o.order_id);
  }
  if (r.status === 'erro') {
    console.error(`[pedido] ${o.order_id} falhou no gerador: ${r.erro}`);
    await q(`UPDATE orders SET status = 'error', updated_at = now() WHERE order_id = $1`, [o.order_id]);
    return { ...o, status: 'error' };
  }
  return o;
}

/** Quem fechou a página no meio também precisa ter a música registrada. */
async function atualizarTodas() {
  const rows = await q(`SELECT * FROM orders WHERE status = 'generating_preview' AND job_id LIKE '%:%' ORDER BY musica_iniciada_em LIMIT 20`);
  for (const o of rows) {
    if (Date.now() - new Date(o.musica_iniciada_em) > 20 * 60e3) await q(`UPDATE orders SET status = 'error' WHERE order_id = $1 AND status = 'generating_preview'`, [o.order_id]);
    else await atualizar(o).catch(e => console.warn('[pedido] consulta:', e.message));
  }
}

const cortes = new Map();
/** Trecho grátis de 45s. Refaz o corte se o servidor tiver reiniciado. */
async function previa(o, n) {
  const faixa = o.faixas?.[n];
  if (!faixa) return null;
  const f = path.join(midia.CACHE, `previa-${o.order_id}-${n}.mp3`);
  if (fs.existsSync(f)) return f;
  if (!cortes.has(f)) {
    const tmp = `${f}.parte`;
    cortes.set(f, trimToFile(faixa.url, tmp, 45).then(() => { fs.renameSync(tmp, f); return f; }).finally(() => cortes.delete(f)));
  }
  return cortes.get(f);
}

/**
 * Entrega a MESMA música que a pessoa ouviu. Pode rodar de novo sem duplicar:
 * cada arquivo só é criado se ainda não existir.
 */
async function entregar(orderId, { email, produto }) {
  let o = await obter(orderId);
  if (!o) throw new Error(`pedido ${orderId} não encontrado`);
  const para = (email || o.email || '').toLowerCase().trim();
  // Quem comprou só a música e depois o kit sobe para kit; o contrário não rebaixa.
  const final = produto === 'kit' || o.produto === 'kit' ? 'kit' : 'musica';
  const subiu = o.produto && o.produto !== final;
  [o] = await q(`UPDATE orders SET pago_em = COALESCE(pago_em, now()), produto = $2, email = COALESCE(NULLIF($3,''), email), updated_at = now() WHERE order_id = $1 RETURNING *`, [orderId, final, para]);
  if (o.entregue_em && !subiu) return;

  if (!o.faixas?.length) {
    // Pagou antes de a prévia ficar pronta, ou pedido antigo sem faixa guardada.
    if (o.status === 'generating_preview' && o.job_id) {
      const faixas = await musica.esperar(o.job_id);
      [o] = await q('UPDATE orders SET faixas = $2 WHERE order_id = $1 RETURNING *', [orderId, JSON.stringify(faixas.slice(0, 2))]);
    } else {
      const { generateFull } = require('./suno');
      const r = await generateFull(o.form_data);
      [o] = await q('UPDATE orders SET faixas = $2, letra = $3 WHERE order_id = $1 RETURNING *', [orderId, JSON.stringify(r.faixas.slice(0, 2)), r.lyrics]);
    }
  }

  const nome = nomeDe(o.form_data);
  const genero = o.form_data?.genero;
  const tem = Object.fromEntries((await midia.doPedido(orderId)).map(m => [m.tipo, m.token]));
  for (const [i, f] of o.faixas.entries()) {
    const tipo = i ? `musica${i + 1}` : 'musica';
    if (!tem[tipo]) tem[tipo] = await midia.guardar({ orderId, nome, genero, tipo, url: f.url });
  }
  if (final === 'kit' && !tem.video) {
    const audio = await midia.arquivo(await midia.obter(tem.musica));
    const dados = await criarVideo({ audio, letra: o.letra || '', titulo: o.titulo || 'Sua música', nome, fundo: o.form_data?.ocasiao === 'natal' ? 'natal' : 'geral' });
    tem.video = await midia.guardar({ orderId, nome, genero, tipo: 'video', dados });
  }
  await q(`UPDATE orders SET status = 'complete', download_token = $2, full_audio_url = $3, entregue_em = now(), updated_at = now() WHERE order_id = $1`, [orderId, tem.musica, o.faixas[0].url]);
  if (o.email) {
    // A música já está salva: se o e-mail falhar, a página de entrega continua valendo.
    await emailService.sendPedidoPronto({ to: o.email, nome, token: tem.musica, kit: final === 'kit' })
      .catch(e => avisarDono('E-mail de entrega falhou', `Pedido ${orderId}: ${e.message}`));
  }
  console.log(`[pedido] ${orderId} entregue (${final})`);
}

const avisos = new Map();
/** E-mail para o dono, no máximo um por assunto a cada hora. */
function avisarDono(assunto, texto) {
  console.error(`[AVISO] ${assunto}: ${texto}`);
  const para = process.env.ALERTA_EMAIL || process.env.GMAIL_USER;
  if (!para || Date.now() - (avisos.get(assunto) || 0) < 3600e3) return;
  avisos.set(assunto, Date.now());
  emailService.dispatchEmail({ to: para, subject: `[Sua Música] ${assunto}`, html: `<p>${texto.replace(/</g, '&lt;')}</p>`, text: texto, logLabel: 'aviso' }).catch(() => {});
}

const hashIp = ip => crypto.createHash('sha256').update(`${process.env.ADMIN_TOKEN || 'sal'}|${ip}`).digest('hex').slice(0, 24);

module.exports = { q, obter, nomeDe, limiteAtingido, cantar, atualizar, atualizarTodas, previa, entregar, avisarDono, hashIp };
