/** Download e reprodução por token. Funciona depois de reiniciar o servidor. */
const express = require('express');
const midia = require('../services/midia');
const p = require('../services/pedidos');
const { generateQrDataUri } = require('../services/qrGenerator');

const router = express.Router();
const erro = res => e => { console.error('[midia]', e.message); if (!res.headersSent) res.status(500).send('Não conseguimos abrir o arquivo agora. Tente de novo em instantes.'); };

async function servir(req, res, anexo) {
  const m = await midia.obter(req.params.token);
  if (!m) return res.status(404).send('Este link não existe mais. Fale com o suporte: suportesuamusicaai@gmail.com');
  const f = await midia.arquivo(m);
  if (!f) return res.status(404).send('Arquivo não disponível.');
  const ext = m.tipo === 'video' ? 'mp4' : 'mp3';
  if (anexo) res.attachment(`Musica para ${m.nome || 'voce'}${m.tipo === 'musica2' ? ' - versao 2' : ''}.${ext}`.replace(/[^\p{L}\p{N} .,-]/gu, ''));
  res.type(ext === 'mp4' ? 'video/mp4' : 'audio/mpeg').set('Cache-Control', 'private, max-age=86400').sendFile(f);
}
router.get('/download/:token', (req, res) => servir(req, res, true).catch(erro(res)));
router.get('/listen/:token', (req, res) => servir(req, res, false).catch(erro(res)));

// Dados da página de presente e da página de entrega.
router.get('/presente/:token', (req, res) => (async () => {
  const m = await midia.obter(req.params.token);
  if (!m) return res.status(404).json({ error: 'not_found' });
  const o = await p.obter(m.order_id);
  const arquivos = o ? Object.fromEntries((await midia.doPedido(m.order_id)).map(x => [x.tipo, x.token])) : { [m.tipo]: m.token };
  const base = (process.env.APP_URL || `${req.protocol}://${req.get('host')}`).trim();
  res.set('Cache-Control', 'no-store').json({
    nome: m.nome, titulo: o?.titulo, letra: o?.letra, de: o?.form_data?.de, ocasiao: o?.form_data?.ocasiao, produto: o?.produto, arquivos,
    link: `${base}/presente?t=${m.token}`, qr: await generateQrDataUri(`${base}/presente?t=${m.token}`),
  });
})().catch(erro(res)));

// Formato antigo, usado por ouvir.html em links já enviados.
router.get('/reveal/:token', (req, res) => midia.obter(req.params.token)
  .then(m => (m ? res.json({ ready: true, nomeDestinatario: m.nome || '', genero: m.genero || '', isVideo: m.tipo === 'video' }) : res.status(404).json({ error: 'not_found' })))
  .catch(erro(res)));

// Usado pelas páginas de créditos e VIP.
router.get('/order-status/:orderId', (req, res) => p.obter(req.params.orderId)
  .then(o => (o ? res.json({ status: o.status, downloadToken: o.status === 'complete' ? o.download_token : null }) : res.status(404).json({ error: 'Pedido não encontrado' })))
  .catch(erro(res)));

module.exports = router;
