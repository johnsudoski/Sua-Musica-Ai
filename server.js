/**
 * SuaMúsicaAI — Backend Server
 * Node.js + Express
 *
 * Rotas:
 *   GET  /health                → health check
 *   GET  /api/config            → config pública (checkout URL)
 *   POST /api/letra             → escreve a letra (grátis)
 *   POST /api/pedido/:id/cantar → gera a música e libera a prévia
 *   POST /api/webhook/ticto     → pagamento, reembolso e carrinho
 *   GET  /api/download/:token   → serve o arquivo comprado
 */

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const generateRoutes = require('./routes/generate');
const webhookRoutes = require('./routes/webhook');
const downloadRoutes = require('./routes/download');
const creditsRoutes = require('./routes/credits');
const adminRoutes = require('./routes/admin');
const lettersRoutes = require('./routes/letters');
const reviewsRoutes = require('./routes/reviews');
const vipRoutes = require('./routes/vip');
const db = require('./services/db');
const { runAbandonedPreviewRecovery } = require('./services/recovery');

const app = express();
const PORT = process.env.PORT || 3000;

// ─── Middleware ───
app.use(cors({
  origin: process.env.FRONTEND_URL || '*',
  methods: ['GET', 'POST'],
}));

app.set('trust proxy', 1); // IP real do visitante atrás do Railway
app.use(express.json({ limit: '200kb' }));
app.use(express.urlencoded({ extended: true }));

// ─── Servir frontend estático ───
// Em produção (Railway) os arquivos ficam em ./public; localmente em ../frontend
const frontendPath = fs.existsSync(path.join(__dirname, 'public'))
  ? path.join(__dirname, 'public')
  : path.join(__dirname, '..', 'frontend');
app.use(express.static(frontendPath, {
  setHeaders: (res, arq) => { if (/\.(jpg|png|mp3|mp4)$/.test(arq)) res.setHeader('Cache-Control', 'public, max-age=604800'); },
}));

// ─── Criar diretório de downloads temporários ───
const downloadsDir = path.join(__dirname, 'downloads');
if (!fs.existsSync(downloadsDir)) fs.mkdirSync(downloadsDir, { recursive: true });

// ─── Rotas da API ───
app.get('/health', (req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));

app.get('/api/config', (req, res) => {
  res.json({
    checkoutUrlMp3:   process.env.TICTO_CHECKOUT_MP3   || 'https://checkout.ticto.app/OD11F0BEB',
    checkoutUrlVideo: process.env.TICTO_CHECKOUT_VIDEO || 'https://checkout.ticto.app/OD8AA1433',
    checkoutUrlPack3: process.env.TICTO_CHECKOUT_PACK3 || 'https://checkout.ticto.app/O2B7D2FC2',
    checkoutUrlCarta: process.env.TICTO_CHECKOUT_CARTA || '',
    videoServiceUrl:   process.env.VIDEO_SERVICE_URL   || '',
    creditsServiceUrl: process.env.CREDITS_SERVICE_URL || '',
  });
});

// Contagem real de pedidos recentes -- alimenta a prova de demanda na landing
// (substitui a escassez genérica "alta demanda agora" por um número de verdade).
app.get('/api/stats/live', async (req, res) => {
  try {
    const count = await db.getRecentOrderCount(24);
    res.json({ count });
  } catch (err) {
    res.json({ count: null });
  }
});

app.use('/api', generateRoutes);
app.use('/api/webhook', webhookRoutes);
app.use('/api', downloadRoutes);
app.use('/api/credits', creditsRoutes);
app.use('/api/admin', adminRoutes);
// A carta é escrita antes do pagamento: limite simples por conexão.
const cartas = new Map();
app.post('/api/letters/generate', (req, res, next) => {
  const l = (cartas.get(req.ip) || []).filter(t => Date.now() - t < 3600e3);
  if (cartas.size > 5000) cartas.clear();
  if (l.length >= 6) return res.status(429).json({ error: 'Muitas cartas em pouco tempo. Espere alguns minutos.' });
  cartas.set(req.ip, [...l, Date.now()]);
  next();
});
app.use('/api/letters', lettersRoutes);
app.use('/api/reviews', reviewsRoutes);
app.use('/api/vip', vipRoutes);

// ─── Página de obrigado ───
app.get('/obrigado', (req, res) => {
  res.sendFile(path.join(frontendPath, 'obrigado.html'));
});

// ─── Entrega (quem comprou) e presente (quem recebe pelo QR) ───
app.get('/entrega', (req, res) => res.sendFile(path.join(frontendPath, 'entrega.html')));
app.get('/presente', (req, res) => res.sendFile(path.join(frontendPath, 'presente.html')));
app.get('/cartao', (req, res) => res.sendFile(path.join(frontendPath, 'cartao.html')));

// ─── Páginas legais ───
app.get('/termos', (req, res) => res.sendFile(path.join(frontendPath, 'termos.html')));
app.get('/privacidade', (req, res) => res.sendFile(path.join(frontendPath, 'privacidade.html')));
app.get('/reembolso', (req, res) => res.sendFile(path.join(frontendPath, 'reembolso.html')));

// ─── SPA fallback ───
app.get('*', (req, res) => {
  res.sendFile(path.join(frontendPath, 'index.html'));
});

// ─── Error handler ───
app.use((err, req, res, _next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Erro interno. Tente novamente.' });
});

// ─── Start ───
// initSchema() pode falhar no cold-start do container: a rede interna do
// Railway às vezes ainda não resolveu o host do Postgres no exato momento
// em que o pool abre a primeira conexão ("Connection terminated
// unexpectedly"). Sem retry, uma única falha transitória deixava o schema
// (ex.: tabela vip_access) permanentemente desatualizado até o próximo
// deploy. Retry com backoff cobre esse race condition sem mascarar erro
// real de configuração (DATABASE_URL ausente/errada continua falhando
// todas as tentativas e loga claramente no final).
async function initSchemaWithRetry(maxAttempts = 5, delayMs = 3000) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await db.initSchema();
      console.log('   Postgres: ✓ schema pronto' + (attempt > 1 ? ` (tentativa ${attempt})` : ''));
      return;
    } catch (err) {
      if (attempt === maxAttempts) {
        console.error(`   Postgres: ✗ erro ao iniciar schema após ${maxAttempts} tentativas:`, err.message);
        return;
      }
      console.warn(`   Postgres: tentativa ${attempt}/${maxAttempts} falhou (${err.message}), tentando de novo em ${delayMs}ms...`);
      await new Promise(r => setTimeout(r, delayMs));
    }
  }
}
initSchemaWithRetry();

app.listen(PORT, () => {
  console.log(`\n🎵 SuaMúsicaAI rodando em http://localhost:${PORT}`);
  console.log(`   Ambiente: ${process.env.NODE_ENV || 'development'}`);
  console.log(`   Gerador:  ${require('./services/musica').ordem().join(' → ') || '✗ nenhuma chave configurada'}`);
});

// ─── Recuperação de preview abandonado ───
// Roda em intervalo fixo (não é cron externo, é o próprio processo que já
// fica de pé o tempo todo). Primeira varredura logo após o boot, depois
// repete a cada 30 minutos.
// ─── Tarefas de fundo ───
const { reprocessarPendentes } = require('./routes/webhook');
const midia = require('./services/midia');
const { atualizarTodas } = require('./services/pedidos');
const rodar = (nome, f) => f().catch(err => console.error(`[${nome}]`, err.message));
setInterval(() => rodar('webhook', reprocessarPendentes), 60 * 1000);
setInterval(() => rodar('previa', atualizarTodas), 45 * 1000);
setInterval(() => rodar('midia', midia.copiarPendentes), 5 * 60 * 1000);

const RECOVERY_INTERVAL_MS = 30 * 60 * 1000;
setTimeout(() => {
  runAbandonedPreviewRecovery().catch(err => console.error('[recovery] erro na varredura inicial:', err.message));
}, 2 * 60 * 1000);
setInterval(() => {
  runAbandonedPreviewRecovery().catch(err => console.error('[recovery] erro na varredura periódica:', err.message));
}, RECOVERY_INTERVAL_MS);

module.exports = app;
