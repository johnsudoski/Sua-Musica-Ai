/**
 * Webhook da Ticto (Postback 2.0): POST /api/webhook/ticto
 *
 * 1. confere o token que vem no corpo;
 * 2. grava o evento (a Ticto repete avisos: a chave única impede entrega dupla);
 * 3. responde na hora e processa depois. O que falhar é refeito sozinho.
 */

const express = require('express');
const crypto = require('crypto');
const db = require('../services/db');
const pedidos = require('../services/pedidos');
const midia = require('../services/midia');
const { generateFull, generateInstrumental } = require('../services/suno');
const { generateLoveLetterSet, generateBehindTheScenes } = require('../services/letterAI');
const { generateImage } = require('../services/imageGen');
const emailService = require('../services/email');
const { sendPurchaseEvent } = require('../services/metaCapi');

const router = express.Router();
const { q, avisarDono } = pedidos;
const appUrl = () => (process.env.APP_URL || '').trim().replace(/\/$/, '');

// Código da oferta na Ticto -> o que entregar.
const OFERTAS = {
  [process.env.TICTO_MP3_PRODUCT || 'OD11F0BEB']: 'mp3',
  [process.env.TICTO_VIDEO_PRODUCT || 'OD8AA1433']: 'video', // Kit: música + vídeo com a letra + cartão
  [process.env.TICTO_PACK3_PRODUCT || 'O2B7D2FC2']: 'pack3',
  [process.env.TICTO_BUMP_INSTRUMENTAL_PRODUCT || 'O56FD8D3A']: 'bump_instrumental',
  [process.env.TICTO_BUMP_CARTAS_PRODUCT || 'OD7EA6425']: 'bump_cartas',
  [process.env.TICTO_BUMP_PLAYLIST_PRODUCT || 'O4E87373F']: 'bump_playlist',
  [process.env.TICTO_UPSELL_ALBUM_PRODUCT || 'OC73D4E60']: 'upsell_album',
  [process.env.TICTO_UPSELL_VIP_PRODUCT || 'OC2127151']: 'upsell_vip',
  ...(process.env.TICTO_CARTA_PRODUCT ? { [process.env.TICTO_CARTA_PRODUCT]: 'carta' } : {}),
};

const PAGO = ['authorized', 'approved', 'paid', 'completed'];
const DEVOLVIDO = ['refunded', 'chargeback', 'chargedback'];

const ALBUM_TEMAS = {
  casal: [
    { tema: 'O primeiro beijo e o primeiro "eu te amo"', genero: 'romantico' },
    { tema: 'O momento mais difícil que superaram juntos', genero: 'mpb' },
    { tema: 'Por que essa pessoa é amada dessa forma', genero: 'pop' },
    { tema: 'O futuro que vocês vão construir juntos', genero: 'pagode' },
  ],
  familia: [
    { tema: 'As lembranças da casa e da infância', genero: 'mpb' },
    { tema: 'O momento mais difícil que a família atravessou unida', genero: 'gospel' },
    { tema: 'O que cada um aprendeu com essa pessoa', genero: 'sertanejo' },
    { tema: 'O que ainda vem pela frente, juntos', genero: 'pagode' },
  ],
};

function igual(a, b) {
  const h = v => crypto.createHash('sha256').update(String(v)).digest();
  return crypto.timingSafeEqual(h(a), h(b));
}

/** Traduz o corpo da Ticto para o que interessa aqui. */
function ler(p) {
  const limpo = v => (v && v !== 'Não Informado' ? String(v) : undefined);
  const tel = p.customer?.phone;
  return {
    status: String(p.status || p.order?.status || '').toLowerCase(),
    hash: limpo(p.order?.hash) || limpo(p.transaction?.hash),
    oferta: limpo(p.item?.offer_code) || limpo(p.offer?.code),
    valor: Number(p.order?.paid_amount || p.item?.amount || 0),
    email: String(p.customer?.email || '').toLowerCase().trim(),
    telefone: tel?.number ? `${tel.ddi || ''}${tel.ddd || ''}${tel.number}` : undefined,
    pedido: limpo(p.tracking?.utm_campaign) || limpo(p.query_params?.utm_campaign),
  };
}

router.post('/ticto', async (req, res) => {
  let p = req.body;
  if (Buffer.isBuffer(p)) { try { p = JSON.parse(p.toString()); } catch { return res.status(400).json({ error: 'JSON inválido' }); } }
  if (!p || typeof p !== 'object') return res.status(400).json({ error: 'JSON inválido' });

  const esperado = (process.env.TICTO_WEBHOOK_TOKEN || '').trim();
  const recebido = String(p.token || req.headers['x-ticto-token'] || (req.headers.authorization || '').replace(/^Bearer /i, '')).trim();
  const ok = !!esperado && !!recebido && igual(recebido, esperado);
  const e = ler(p);
  const { token: _segredo, ...semToken } = p;
  try {
    if (!ok) {
      // Guarda sem entregar: se for só o token trocado no painel, nenhuma venda se perde.
      const [r] = await q(`SELECT count(*)::int AS n FROM webhook_eventos WHERE status = 'token_invalido' AND criado_em > now() - interval '1 day'`);
      if (r.n < 200) {
        await q(`INSERT INTO webhook_eventos (chave, status, payload, processado_em) VALUES ($1,'token_invalido',$2, now()) ON CONFLICT DO NOTHING`,
          [`invalido|${e.hash || crypto.randomUUID()}|${e.oferta}|${e.status}`, JSON.stringify(semToken)]);
        if (PAGO.includes(e.status)) avisarDono('Venda recusada: token da Ticto não confere', 'Chegou um aviso de pagamento com token diferente do TICTO_WEBHOOK_TOKEN. Confira o token no painel da Ticto. O aviso ficou guardado e nada foi entregue.');
      }
      return res.status(401).json({ error: 'token inválido' });
    }
    // Sem hash não dá para saber se é repetição: usa o corpo inteiro como chave.
    const id = e.hash || crypto.createHash('sha256').update(JSON.stringify(semToken)).digest('hex');
    const [novo] = await q(`INSERT INTO webhook_eventos (chave, status, payload) VALUES ($1,$2,$3) ON CONFLICT (chave) DO NOTHING RETURNING id`,
      [`${id}|${e.oferta}|${e.status}`, e.status, JSON.stringify(semToken)]);
    res.json({ received: true, repetido: !novo });
    if (novo) processar(novo.id);
  } catch (err) {
    // Sem gravar não confirma: a Ticto tenta de novo.
    console.error('[ticto] não gravou o evento:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'tente novamente' });
  }
});

const MAX_TENTATIVAS = 6;

async function processar(id) {
  // Reserva por 15 min para duas rodadas não entregarem ao mesmo tempo.
  const [ev] = await q(`UPDATE webhook_eventos SET tentativas = tentativas + 1, proxima_em = now() + interval '15 minutes'
    WHERE id = $1 AND processado_em IS NULL AND proxima_em <= now() AND tentativas < ${MAX_TENTATIVAS} RETURNING *`, [id]).catch(() => []);
  if (!ev) return;
  const e = ler(ev.payload);
  try {
    if (PAGO.includes(e.status)) await pago(e, ev);
    else if (DEVOLVIDO.includes(e.status)) await devolvido(e);
    else await db.updateOrderContact(e.pedido, e.email, { phone: e.telefone, checkoutStatus: e.status });
    await q('UPDATE webhook_eventos SET processado_em = now(), erro = NULL WHERE id = $1', [id]);
  } catch (err) {
    console.error(`[ticto] evento ${id} falhou (tentativa ${ev.tentativas}): ${err.message}`);
    await q(`UPDATE webhook_eventos SET erro = $2, proxima_em = now() + make_interval(mins => $3) WHERE id = $1`, [id, err.message.slice(0, 500), 2 ** ev.tentativas]).catch(() => {});
    if (PAGO.includes(e.status)) avisarDono(ev.tentativas >= MAX_TENTATIVAS ? 'Venda paga NÃO entregue: precisa de você' : 'Venda paga com entrega atrasada', `Evento ${id}, oferta ${e.oferta}, tentativa ${ev.tentativas} de ${MAX_TENTATIVAS}. Erro: ${err.message}`);
  }
}

/** Chamado de tempos em tempos pelo servidor: refaz o que ficou pendente. */
async function reprocessarPendentes() {
  const rows = await q(`SELECT id FROM webhook_eventos WHERE processado_em IS NULL AND proxima_em <= now() AND tentativas < ${MAX_TENTATIVAS} ORDER BY id LIMIT 5`);
  for (const r of rows) await processar(r.id);
}

async function localizar(e) {
  const o = await pedidos.obter(e.pedido);
  if (o) return o;
  const [r] = await q(`SELECT * FROM orders WHERE email = $1 AND status IN ('preview_ready','generating_preview') ORDER BY created_at DESC LIMIT 1`, [e.email]);
  return r || null;
}

async function pago(e, ev) {
  let produto = OFERTAS[e.oferta];
  if (!produto) {
    // Oferta nova no painel: se aponta para um pedido, decide pelo valor pago.
    if (!(await pedidos.obter(e.pedido)) || e.valor < 1400) throw new Error(`oferta ${e.oferta} desconhecida`);
    produto = e.valor >= 3000 ? 'video' : 'mp3';
    avisarDono('Oferta nova da Ticto sem cadastro', `A oferta ${e.oferta} não está na lista do sistema. Tratei como "${produto}" pelo valor pago.`);
  }
  const o = ['mp3', 'video'].includes(produto) ? await localizar(e) : await pedidos.obter(e.pedido);
  await db.updateOrderContact(o?.order_id || e.pedido, e.email, { phone: e.telefone, checkoutStatus: e.status });

  if (ev.tentativas === 1) {
    await db.recordSale({ productType: produto, valueCents: e.valor, email: e.email, campaignId: o?.order_id || e.pedido, hash: e.hash });
    sendPurchaseEvent({ email: e.email, phone: e.telefone, value: e.valor / 100, eventId: o && ['mp3', 'video'].includes(produto) ? `${o.order_id}-purchase` : `${e.hash}-${e.oferta}`, fbp: o?.form_data?.fbp, fbc: o?.form_data?.fbc });
  }

  if (produto === 'mp3' || produto === 'video') {
    if (o) return pedidos.entregar(o.order_id, { email: e.email, produto: produto === 'video' ? 'kit' : 'musica' });
    if (produto === 'video' && e.pedido && await db.getVideoRequestByRequestId(e.pedido)) return handleVideoPurchase(e.pedido, e.email);
    throw new Error(`pagamento sem pedido correspondente (utm_campaign: ${e.pedido || 'vazio'})`);
  }
  const extras = {
    pack3: () => handlePack3Purchase(e.email),
    carta: () => handleCartaPurchase(e.pedido, e.email),
    bump_instrumental: () => handleBumpInstrumental(e.pedido, e.email),
    bump_cartas: () => handleBumpCartas(e.pedido, e.email),
    bump_playlist: () => handleBumpPlaylist(e.pedido, e.email),
    upsell_album: () => handleUpsellAlbumPurchase(e.pedido, e.email),
    upsell_vip: () => handleUpsellVipPurchase(e.pedido, e.email),
  };
  return extras[produto]();
}

async function devolvido(e) {
  const produto = OFERTAS[e.oferta] || (e.valor >= 1400 ? 'mp3' : null);
  await db.refundSale({ hash: e.hash, productType: produto });
  const [o] = e.pedido ? await q('SELECT * FROM orders WHERE order_id = $1', [e.pedido]) : await q('SELECT * FROM orders WHERE email = $1 AND pago_em IS NOT NULL ORDER BY pago_em DESC LIMIT 1', [e.email]);
  if ((produto === 'mp3' || produto === 'video') && o) {
    await midia.revogar(o.order_id);
    await q(`UPDATE orders SET status = 'reembolsado', pago_em = NULL, checkout_status = $2, updated_at = now() WHERE order_id = $1`, [o.order_id, e.status]);
  }
  if (produto === 'upsell_album' && o) await midia.revogar(`${o.order_id}-album-%`);
  if (produto === 'bump_instrumental' && o) await midia.revogar(`${o.order_id}-instrumental`);
  if (produto === 'pack3') await q('UPDATE credits SET balance = GREATEST(balance - 3, 0), updated_at = now() WHERE email = $1', [e.email]);
  if (produto === 'upsell_vip') await q('UPDATE vip_access SET vip_until = now(), updated_at = now() WHERE email = $1', [e.email]);
  avisarDono(e.status === 'refunded' ? 'Reembolso' : 'Chargeback', `Oferta ${produto || e.oferta}. O acesso foi retirado.`);
}

/** Salva uma música extra uma vez só; numa nova tentativa reaproveita a que já existe. */
async function extra(chave, dados, gerar) {
  const [pronta] = await midia.doPedido(chave);
  if (pronta) return pronta.token;
  const { audioUrl } = await gerar();
  return midia.guardar({ orderId: chave, ...dados, url: audioUrl });
}

// ─── Order Bump: Áudio-Mensagem Personalizada (versão instrumental) ───
async function handleBumpInstrumental(orderId, email) {
  if (!orderId) throw new Error('Bump Instrumental: sem orderId (utm_campaign) — não é possível localizar a música');
  const row = await db.getOrder(orderId).catch(() => null);
  if (!row?.form_data) throw new Error(`Bump Instrumental: pedido ${orderId} não encontrado`);

  const emailTo = (email || row.email || '').toLowerCase().trim();
  if (!emailTo) throw new Error(`Bump Instrumental: sem email para orderId ${orderId}`);

  try {
    const token = await extra(`${orderId}-instrumental`, { nome: row.form_data.nomeDestinatario, genero: row.form_data.genero }, () => generateInstrumental(row.form_data));

    await emailService.sendBumpInstrumentalEmail({
      to: emailTo,
      nomeDestinatario: row.form_data.nomeDestinatario,
      downloadUrl: `${appUrl()}/api/download/${token}`,
    });
    console.log(`Bump Instrumental: entregue para ${emailTo} (orderId ${orderId})`);
  } catch (err) {
    console.error(`Bump Instrumental: falha ao gerar/entregar para orderId ${orderId}:`, err.message);
    throw err;
  }
}

// ─── Order Bump: Kit 12 Cartas de Amor (uma por mês/ocasião) ───
async function handleBumpCartas(orderId, email) {
  if (!orderId) throw new Error('Bump Cartas: sem orderId (utm_campaign) — não é possível localizar a história');
  const row = await db.getOrder(orderId).catch(() => null);
  if (!row?.form_data) throw new Error(`Bump Cartas: pedido ${orderId} não encontrado`);

  const emailTo = (email || row.email || '').toLowerCase().trim();
  if (!emailTo) throw new Error(`Bump Cartas: sem email para orderId ${orderId}`);

  try {
    const letters = await generateLoveLetterSet({
      nomeDestinatario: row.form_data.nomeDestinatario,
      relacao: row.form_data.relacao,
      memoria: row.form_data.memoria,
    });
    await emailService.sendBumpCartasEmail({ to: emailTo, nomeDestinatario: row.form_data.nomeDestinatario, letters });
    console.log(`Bump Cartas: entregue para ${emailTo} (orderId ${orderId})`);
  } catch (err) {
    console.error(`Bump Cartas: falha ao gerar/entregar para orderId ${orderId}:`, err.message);
    throw err;
  }
}

// ─── Upsell: Álbum Completo (4 músicas extras + capa + linha do tempo + behind the scenes) ───
// Vídeo-compilation NÃO está incluso -- o serviço externo de vídeo atual foi
// desenhado pra 1 música só, compilar 5 num vídeo de 15min precisa de infra
// que ainda não existe. Entrega real: 4 músicas + os 3 bônus gerados de verdade.
async function handleUpsellAlbumPurchase(orderId, email) {
  if (!orderId) throw new Error('Upsell Álbum: sem orderId (utm_campaign) — não é possível localizar a história');
  const row = await db.getOrder(orderId).catch(() => null);
  if (!row?.form_data) throw new Error(`Upsell Álbum: pedido ${orderId} não encontrado`);

  const emailTo = (email || row.email || '').toLowerCase().trim();
  if (!emailTo) throw new Error(`Upsell Álbum: sem email para orderId ${orderId}`);

  const nomeDestinatario = row.form_data.nomeDestinatario;
  const songs = [];
  const temas = ['namorado', 'esposo'].includes(row.form_data.relacao) ? ALBUM_TEMAS.casal : ALBUM_TEMAS.familia;
  let falhou = null;

  for (const t of temas) {
    try {
      const formDataVariant = {
        ...row.form_data,
        memoria: `${row.form_data.memoria} (foco desta música: ${t.tema})`,
        genero: t.genero,
      };
      const token = await extra(`${orderId}-album-${temas.indexOf(t)}`, { nome: nomeDestinatario, genero: t.genero }, () => generateFull(formDataVariant));
      songs.push({ tema: t.tema, downloadUrl: `${appUrl()}/api/download/${token}` });
    } catch (err) {
      falhou = err;
      console.error(`Upsell Álbum: falha ao gerar música do tema "${t.tema}" (orderId ${orderId}):`, err.message);
    }
  }

  // Faltou música: tenta de novo mais tarde (as prontas ficam guardadas).
  if (falhou) throw new Error(`álbum incompleto: ${falhou.message}`);

  let coverUrl = null, timelineUrl = null, behindTheScenes = null;
  try {
    const coverPrompt = `Dark background gradient from deep navy-black to soft pink-purple glow, romantic modern aesthetic, cinematic lighting, blurred bokeh light particles. Center composition: a premium vinyl album cover mockup floating at a slight angle, glowing grooves catching pink-purple light, five small glowing musical notes orbiting around it. Premium minimalist digital product cover, no text, no logos, no realistic human faces, square 1:1 aspect ratio, glossy premium finish.`;
    const cover = await generateImage({ prompt: coverPrompt });
    coverUrl = cover.imageUrl;
  } catch (err) { console.error(`Upsell Álbum: falha ao gerar capa (orderId ${orderId}):`, err.message); }

  try {
    const timelinePrompt = `Dark background gradient from deep navy-black to soft pink-purple glow, elegant infographic style, illustrated timeline with glowing connecting line, small romantic icons (hearts, music notes) marking points along the line, premium minimalist aesthetic, no text, no logos, no realistic human faces, square 1:1 aspect ratio.`;
    const timeline = await generateImage({ prompt: timelinePrompt });
    timelineUrl = timeline.imageUrl;
  } catch (err) { console.error(`Upsell Álbum: falha ao gerar linha do tempo (orderId ${orderId}):`, err.message); }

  try {
    behindTheScenes = await generateBehindTheScenes({
      nomeDestinatario,
      relacao: row.form_data.relacao,
      memoria: row.form_data.memoria,
      temas: ['A música original que você já recebeu', ...temas.map(t => t.tema)],
    });
  } catch (err) { console.error(`Upsell Álbum: falha ao gerar behind the scenes (orderId ${orderId}):`, err.message); }

  try {
    await emailService.sendUpsellAlbumEmail({ to: emailTo, nomeDestinatario, songs, coverUrl, timelineUrl, behindTheScenes });
    console.log(`Upsell Álbum: entregue para ${emailTo} (orderId ${orderId}, ${songs.length}/4 músicas extras geradas)`);
  } catch (err) {
    console.error(`Upsell Álbum: falha ao enviar email final (orderId ${orderId}):`, err.message);
    throw err;
  }
}

// ─── Upsell: VIP Acesso Ilimitado por 1 ano ───
async function handleUpsellVipPurchase(orderId, email) {
  const row = orderId ? await db.getOrder(orderId).catch(() => null) : null;
  const emailTo = (email || row?.email || '').toLowerCase().trim();
  if (!emailTo) throw new Error(`Upsell VIP: sem email para orderId ${orderId}`);

  try {
    const vipUntil = await db.grantVipAccess(emailTo, 365);
    const vipUrl = `${appUrl()}/vip.html`;
    await emailService.sendUpsellVipEmail({ to: emailTo, vipUntil, vipUrl });
    console.log(`Upsell VIP: acesso concedido para ${emailTo} até ${vipUntil}`);
  } catch (err) {
    console.error(`Upsell VIP: falha ao conceder acesso para ${emailTo}:`, err.message);
    throw err;
  }
}

// ─── Order Bump: Playlist Romântica Curada (curadoria fixa por gênero, sem geração dinâmica) ───
async function handleBumpPlaylist(orderId, email) {
  if (!orderId) throw new Error('Bump Playlist: sem orderId (utm_campaign)');
  const row = await db.getOrder(orderId).catch(() => null);
  const emailTo = (email || row?.email || '').toLowerCase().trim();
  if (!emailTo) throw new Error(`Bump Playlist: sem email para orderId ${orderId}`);

  const genero = row?.form_data?.genero || 'romantico';
  try {
    await emailService.sendBumpPlaylistEmail({ to: emailTo, genero });
    console.log(`Bump Playlist: entregue para ${emailTo} (orderId ${orderId}, gênero ${genero})`);
  } catch (err) {
    console.error(`Bump Playlist: falha ao entregar para orderId ${orderId}:`, err.message);
    throw err;
  }
}

// ─── Carta de Amor: desbloqueia o texto completo (já foi gerado no preview) ───
async function handleCartaPurchase(letterId, email) {
  if (!letterId) {
    throw new Error('Carta: sem letterId (utm_campaign) — não é possível desbloquear');
  }
  const letter = await db.markLetterPaid(letterId, email);
  if (!letter) {
    throw new Error(`Carta: letterId ${letterId} não encontrado`);
  }
  console.log(`Carta: desbloqueada para ${email} (letterId ${letterId})`);
}

// ─── Pacote 3 Músicas: concede créditos (a criação acontece na página de créditos) ───
async function handlePack3Purchase(email) {
  if (!email) {
    throw new Error('Pack3: sem email no payload — não é possível conceder créditos');
  }
  const normalized = email.toLowerCase().trim();
  const balance = await db.grantCredits(normalized, 3);
  console.log(`Pack3: +3 créditos para ${normalized} (saldo agora: ${balance})`);

  // Os créditos já foram gravados -- uma falha de email aqui não deve
  // reverter nada, só falta a notificação.
  try {
    const creditsUrl = process.env.CREDITS_SERVICE_URL || process.env.APP_URL || '';
    await emailService.sendCreditsEmail({ to: normalized, balance, creditsUrl });
  } catch (emailErr) {
    console.error(`Pack3: créditos concedidos para ${normalized} mas falha ao enviar email:`, emailErr.message);
  }
}

// ─── Vídeo Homenagem: gera a música e marca o pedido como pago; a montagem
// do vídeo em si é feita pelo serviço separado "Vídeo Homenagem" ───
async function handleVideoPurchase(requestId, email) {
  if (!requestId) {
    throw new Error('Vídeo Homenagem: sem request_id (utm_campaign) — não é possível localizar o pedido');
  }
  const videoRequest = await db.getVideoRequestByRequestId(requestId);
  if (!videoRequest) {
    throw new Error(`Vídeo Homenagem: request_id ${requestId} não encontrado em video_requests`);
  }

  console.log(`Vídeo Homenagem: gerando música para request_id ${requestId}...`);
  const { audioUrl } = await generateFull(videoRequest.form_data || {});
  await db.markVideoRequestPaid(requestId, { email, audioUrl });
  console.log(`Vídeo Homenagem: música pronta para request_id ${requestId} — aguardando montagem do vídeo`);
}

module.exports = router;
module.exports.reprocessarPendentes = reprocessarPendentes;
module.exports.processar = processar;
