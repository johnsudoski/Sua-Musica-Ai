/**
 * Camada de acesso ao Postgres compartilhado.
 * Usado pelo site principal e (via DATABASE_URL da rede interna do Railway)
 * pelos serviços "Vídeo Homenagem" e "Minhas Músicas".
 */

const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('railway.internal') ? false : { rejectUnauthorized: false },
  // Railway/Postgres fecha conexões ociosas por volta de 30min. Sem essas
  // opções, o pool mantém conexões "mortas" em cache e o próximo `pool.query`
  // (ex.: o cron de recuperação de preview abandonado, que roda a cada 30min)
  // estoura "Connection terminated unexpectedly". As opções abaixo fazem o
  // pool reciclar conexões ociosas ANTES do timeout da infra e usam TCP
  // keepalive para detectar conexões mortas rapidamente.
  keepAlive: true,
  keepAliveInitialDelayMillis: 10000, // começa a mandar keepalive após 10s de ociosidade
  idleTimeoutMillis: 25 * 60 * 1000, // recicla conexões ociosas com 25min (margem segura abaixo do timeout de ~30min do Railway)
  maxLifetimeSeconds: 30 * 60, // força reciclagem da conexão após 30min de vida, mesmo se estiver em uso intermitente
  allowExitOnIdle: false,
});

// Conexões ociosas no pool podem ser fechadas pela infra (Railway) a
// qualquer momento; sem esse handler, o erro emitido pelo client ocioso
// não tem listener e derruba o processo Node inteiro. Aqui apenas logamos --
// o pg-pool já remove o client morto e cria um novo na próxima query.
pool.on('error', (err) => {
  console.error('[db] Erro em conexão ociosa do pool (client removido/recriado):', err.message);
});

async function initSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS credits (
      email TEXT PRIMARY KEY,
      balance INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS vip_access (
      email TEXT PRIMARY KEY,
      vip_until TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS video_requests (
      id SERIAL PRIMARY KEY,
      request_id TEXT UNIQUE NOT NULL,
      email TEXT,
      nome_destinatario TEXT,
      form_data JSONB,
      brief TEXT,
      uploaded_files JSONB NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'submitted',
      audio_url TEXT,
      video_url TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_video_requests_email ON video_requests(email);
    CREATE INDEX IF NOT EXISTS idx_video_requests_status ON video_requests(status);
    ALTER TABLE video_requests ADD COLUMN IF NOT EXISTS request_type TEXT NOT NULL DEFAULT 'tribute';

    CREATE TABLE IF NOT EXISTS orders (
      order_id TEXT PRIMARY KEY,
      email TEXT,
      form_data JSONB,
      status TEXT NOT NULL DEFAULT 'generating_preview',
      job_id TEXT,
      preview_url TEXT,
      download_token TEXT,
      full_audio_url TEXT,
      source TEXT DEFAULT 'site',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS phone TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS checkout_status TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS recovery_email_sent_at TIMESTAMPTZ;
    CREATE INDEX IF NOT EXISTS idx_orders_email ON orders(email);
    CREATE INDEX IF NOT EXISTS idx_orders_status_created ON orders(status, created_at);

    CREATE TABLE IF NOT EXISTS reviews (
      id SERIAL PRIMARY KEY,
      order_id TEXT,
      email TEXT,
      nome_destinatario TEXT,
      rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
      texto TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_reviews_status ON reviews(status);

    CREATE TABLE IF NOT EXISTS letters (
      id TEXT PRIMARY KEY,
      order_id TEXT,
      email TEXT,
      nome_destinatario TEXT,
      relacao TEXT,
      memoria TEXT,
      letter_text TEXT,
      status TEXT NOT NULL DEFAULT 'preview',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_letters_email ON letters(email);

    CREATE TABLE IF NOT EXISTS sales (
      id SERIAL PRIMARY KEY,
      product_type TEXT NOT NULL,
      value_cents INTEGER NOT NULL,
      email TEXT,
      campaign_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_sales_created_at ON sales(created_at);
    CREATE INDEX IF NOT EXISTS idx_sales_product_type ON sales(product_type);

    ALTER TABLE orders ADD COLUMN IF NOT EXISTS letra TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS titulo TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS faixas JSONB;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS ajustes INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS ip_hash TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS musica_iniciada_em TIMESTAMPTZ;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS produto TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS pago_em TIMESTAMPTZ;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS entregue_em TIMESTAMPTZ;
    CREATE INDEX IF NOT EXISTS idx_orders_musica ON orders(musica_iniciada_em);

    ALTER TABLE sales ADD COLUMN IF NOT EXISTS hash TEXT;
    ALTER TABLE sales ADD COLUMN IF NOT EXISTS reembolsada_em TIMESTAMPTZ;

    CREATE TABLE IF NOT EXISTS midias (
      token TEXT PRIMARY KEY,
      order_id TEXT,
      nome TEXT,
      genero TEXT,
      tipo TEXT NOT NULL DEFAULT 'musica',
      url TEXT,
      dados BYTEA,
      revogado BOOLEAN NOT NULL DEFAULT false,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      expira_em TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_midias_order ON midias(order_id);

    CREATE TABLE IF NOT EXISTS webhook_eventos (
      id SERIAL PRIMARY KEY,
      chave TEXT UNIQUE NOT NULL,
      status TEXT,
      payload JSONB NOT NULL,
      tentativas INTEGER NOT NULL DEFAULT 0,
      proxima_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      erro TEXT,
      processado_em TIMESTAMPTZ,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_webhook_pendente ON webhook_eventos(processado_em, criado_em);
  `);
}

// ─── Créditos (pacote de 3 músicas) ───

async function grantCredits(email, amount) {
  const normalized = email.toLowerCase().trim();
  const result = await pool.query(
    `INSERT INTO credits (email, balance, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (email) DO UPDATE SET balance = credits.balance + $2, updated_at = now()
     RETURNING balance`,
    [normalized, amount]
  );
  return result.rows[0].balance;
}

async function getCredits(email) {
  const normalized = email.toLowerCase().trim();
  const result = await pool.query(`SELECT balance FROM credits WHERE email = $1`, [normalized]);
  return result.rows[0]?.balance ?? 0;
}

// Decrementa 1 crédito de forma atômica; retorna false se não havia saldo.
async function consumeCredit(email) {
  const normalized = email.toLowerCase().trim();
  const result = await pool.query(
    `UPDATE credits SET balance = balance - 1, updated_at = now()
     WHERE email = $1 AND balance > 0
     RETURNING balance`,
    [normalized]
  );
  return result.rows.length > 0;
}

// ─── Acesso VIP (assinatura anual, acesso ilimitado) ───

// Concede/renova VIP por `days` a partir de AGORA (não empilha em cima do
// que sobrava -- é o comportamento correto pra renovação de assinatura:
// cada pagamento aprovado da Ticto para o offer_id do VIP passa por aqui,
// tanto a primeira compra quanto renovações futuras).
async function grantVipAccess(email, days = 365) {
  const normalized = email.toLowerCase().trim();
  const result = await pool.query(
    `INSERT INTO vip_access (email, vip_until, updated_at)
     VALUES ($1, now() + ($2 || ' days')::interval, now())
     ON CONFLICT (email) DO UPDATE SET vip_until = now() + ($2 || ' days')::interval, updated_at = now()
     RETURNING vip_until`,
    [normalized, days]
  );
  return result.rows[0].vip_until;
}

async function checkVipStatus(email) {
  const normalized = (email || '').toLowerCase().trim();
  if (!normalized) return { isVip: false, vipUntil: null };
  const result = await pool.query(`SELECT vip_until FROM vip_access WHERE email = $1`, [normalized]);
  const row = result.rows[0];
  if (!row) return { isVip: false, vipUntil: null };
  const isVip = new Date(row.vip_until) > new Date();
  return { isVip, vipUntil: row.vip_until };
}

// Uso justo do VIP: conta quantas músicas essa pessoa já gerou pelo painel
// VIP (source='vip') nos últimos 365 dias corridos. Não é anunciado na
// página -- é só uma trava interna contra o cliente outlier que geraria
// centenas de músicas só porque "é ilimitado".
async function countVipUsageThisYear(email) {
  const normalized = (email || '').toLowerCase().trim();
  if (!normalized) return 0;
  const result = await pool.query(
    `SELECT count(*)::int AS n FROM orders
     WHERE email = $1 AND source = 'vip' AND created_at >= now() - interval '365 days'`,
    [normalized]
  );
  return result.rows[0]?.n || 0;
}

// ─── Pedidos de Vídeo Homenagem ───

async function createVideoRequest({ requestId, email, formData, brief, uploadedFiles }) {
  await pool.query(
    `INSERT INTO video_requests (request_id, email, nome_destinatario, form_data, brief, uploaded_files)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      requestId,
      email || null,
      formData?.nomeDestinatario || null,
      JSON.stringify(formData || {}),
      brief || null,
      JSON.stringify(uploadedFiles || []),
    ]
  );
}

async function markVideoRequestPaid(requestId, { email, audioUrl }) {
  const result = await pool.query(
    `UPDATE video_requests SET status = 'paid', email = COALESCE($2, email), audio_url = $3, updated_at = now()
     WHERE request_id = $1
     RETURNING *`,
    [requestId, email || null, audioUrl || null]
  );
  return result.rows[0] || null;
}

async function getVideoRequestsByStatus(status) {
  const result = await pool.query(`SELECT * FROM video_requests WHERE status = $1 ORDER BY created_at ASC`, [status]);
  return result.rows;
}

async function getVideoRequestByRequestId(requestId) {
  const result = await pool.query(`SELECT * FROM video_requests WHERE request_id = $1`, [requestId]);
  return result.rows[0] || null;
}

async function getVideoRequestsByEmail(email) {
  const normalized = email.toLowerCase().trim();
  const result = await pool.query(`SELECT * FROM video_requests WHERE email = $1 ORDER BY created_at DESC`, [normalized]);
  return result.rows;
}

async function updateVideoRequestStatus(requestId, status, extra = {}) {
  const fields = ['status = $2', 'updated_at = now()'];
  const values = [requestId, status];
  let i = 3;
  for (const [key, val] of Object.entries(extra)) {
    fields.push(`${key} = $${i}`);
    values.push(val);
    i++;
  }
  await pool.query(`UPDATE video_requests SET ${fields.join(', ')} WHERE request_id = $1`, values);
}

// ─── Avaliações reais de clientes ───

async function createReview({ orderId, email, nomeDestinatario, rating, texto }) {
  const result = await pool.query(
    `INSERT INTO reviews (order_id, email, nome_destinatario, rating, texto)
     VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [orderId || null, (email || '').toLowerCase().trim() || null, nomeDestinatario || null, rating, texto || null]
  );
  return result.rows[0].id;
}

async function hasReviewForOrder(orderId) {
  const result = await pool.query(`SELECT id FROM reviews WHERE order_id = $1 LIMIT 1`, [orderId]);
  return result.rows.length > 0;
}

async function getApprovedReviews(limit = 20) {
  const result = await pool.query(
    `SELECT nome_destinatario, rating, texto, created_at FROM reviews
     WHERE status = 'approved' ORDER BY created_at DESC LIMIT $1`,
    [limit]
  );
  return result.rows;
}

async function getReviewStats() {
  const result = await pool.query(
    `SELECT COUNT(*)::int AS total, AVG(rating)::numeric(2,1) AS media
     FROM reviews WHERE status IN ('approved','pending')`
  );
  return result.rows[0];
}

// ─── Cartas de Amor (upsell gerado por IA) ───

async function createLetter({ letterId, orderId, email, nomeDestinatario, relacao, memoria, letterText }) {
  await pool.query(
    `INSERT INTO letters (id, order_id, email, nome_destinatario, relacao, memoria, letter_text)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [letterId, orderId || null, (email || '').toLowerCase().trim() || null, nomeDestinatario || null, relacao || null, memoria || null, letterText]
  );
}

async function getLetter(letterId) {
  const result = await pool.query(`SELECT * FROM letters WHERE id = $1`, [letterId]);
  return result.rows[0] || null;
}

async function markLetterPaid(letterId, email) {
  const result = await pool.query(
    `UPDATE letters SET status = 'paid', email = COALESCE($2, email), updated_at = now() WHERE id = $1 RETURNING *`,
    [letterId, (email || '').toLowerCase().trim() || null]
  );
  return result.rows[0] || null;
}

// ─── Pedidos (backup de segurança -- o Map em memória continua sendo a
// fonte "quente"; isso existe pra recuperar em caso de restart/deploy no
// meio do processamento, o que já causou perda real de pedido de cliente) ───

async function saveOrder(order) {
  try {
    await pool.query(
      `INSERT INTO orders (order_id, email, form_data, status, job_id, preview_url, download_token, full_audio_url, source, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now())
       ON CONFLICT (order_id) DO UPDATE SET
         email = EXCLUDED.email,
         form_data = EXCLUDED.form_data,
         status = EXCLUDED.status,
         job_id = EXCLUDED.job_id,
         preview_url = EXCLUDED.preview_url,
         download_token = EXCLUDED.download_token,
         full_audio_url = EXCLUDED.full_audio_url,
         updated_at = now()`,
      [
        order.orderId,
        (order.emailEntrega || order.formData?.emailEntrega || '').toLowerCase().trim() || null,
        JSON.stringify(order.formData || {}),
        order.status || 'generating_preview',
        order.jobId || null,
        order.previewUrl || null,
        order.downloadToken || null,
        order.fullAudioUrl || null,
        order.source || 'site',
      ]
    );
  } catch (err) {
    // Nunca deixa a persistência de backup derrubar o fluxo principal
    console.error('[db] Erro ao salvar order (backup):', err.message);
  }
}

// Atualiza telefone/status de checkout do pedido em QUALQUER evento da Ticto
// (pago ou nao) -- permite listar leads de PIX pendente com telefone pronto
// pra recuperacao, sem depender de export manual do painel da Ticto.
async function updateOrderContact(orderId, email, { phone, checkoutStatus }) {
  try {
    if (orderId) {
      const result = await pool.query(
        `UPDATE orders SET phone = COALESCE($2, phone), checkout_status = COALESCE($3, checkout_status), updated_at = now()
         WHERE order_id = $1 RETURNING order_id`,
        [orderId, phone || null, checkoutStatus || null]
      );
      if (result.rows.length > 0) return;
    }
    const normalized = (email || '').toLowerCase().trim();
    if (normalized) {
      await pool.query(
        `UPDATE orders SET phone = COALESCE($2, phone), checkout_status = COALESCE($3, checkout_status), updated_at = now()
         WHERE order_id = (SELECT order_id FROM orders WHERE email = $1 ORDER BY created_at DESC LIMIT 1)`,
        [normalized, phone || null, checkoutStatus || null]
      );
    }
  } catch (err) {
    console.error('[db] Erro ao atualizar contato do pedido:', err.message);
  }
}

// Lista pedidos sem compra concluida que ja tem telefone capturado --
// e a fila pronta pra recuperacao via WhatsApp.
async function getPendingLeadsWithPhone() {
  const result = await pool.query(
    `SELECT order_id, email, phone, checkout_status, form_data, created_at
     FROM orders
     WHERE phone IS NOT NULL AND status != 'complete'
     ORDER BY created_at DESC`
  );
  return result.rows;
}

// Contagem real de pedidos nas ultimas N horas -- usado pra mostrar prova de
// demanda de verdade na landing page (em vez de escassez generica sem numero).
async function getRecentOrderCount(hours = 24) {
  const safeHours = Math.max(1, Math.min(168, parseInt(hours, 10) || 24));
  const result = await pool.query(
    `SELECT COUNT(*)::int AS count FROM orders WHERE created_at >= now() - ($1 || ' hours')::interval`,
    [safeHours]
  );
  return result.rows[0]?.count ?? 0;
}

async function getOrder(orderId) {
  const result = await pool.query(`SELECT * FROM orders WHERE order_id = $1`, [orderId]);
  return result.rows[0] || null;
}

async function getOrderByEmail(email, status) {
  const normalized = (email || '').toLowerCase().trim();
  const params = [normalized];
  let query = `SELECT * FROM orders WHERE email = $1`;
  if (status) {
    query += ` AND status = $2`;
    params.push(status);
  }
  query += ` ORDER BY created_at DESC LIMIT 1`;
  const result = await pool.query(query, params);
  return result.rows[0] || null;
}

// ─── Recuperação de preview abandonado ───
// Pedidos que ouviram o preview (status='preview_ready') e nunca avançaram
// pra compra (status só muda quando o pagamento é confirmado). Janela
// [minHours, maxDays] evita mandar recuperação cedo demais (pessoa ainda
// decidindo) ou tarde demais (lembrança já esfriou / parece spam).
async function getAbandonedPreviews({ minHours = 2, maxDays = 3 } = {}) {
  const result = await pool.query(
    `SELECT order_id, email, form_data, created_at FROM orders
     WHERE status = 'preview_ready'
       AND recovery_email_sent_at IS NULL
       AND email IS NOT NULL AND email <> ''
       AND created_at <= now() - ($1 || ' hours')::interval
       AND created_at >= now() - ($2 || ' days')::interval
     ORDER BY created_at ASC
     LIMIT 200`,
    [minHours, maxDays]
  );
  return result.rows;
}

async function markRecoveryEmailSent(orderId) {
  await pool.query(`UPDATE orders SET recovery_email_sent_at = now() WHERE order_id = $1`, [orderId]);
}

// Reconstrói o formato usado por global.pendingOrders a partir da linha do Postgres
function orderRowToMemoryFormat(row) {
  return {
    orderId: row.order_id,
    jobId: row.job_id || undefined,
    formData: row.form_data || {},
    emailEntrega: row.email || undefined,
    status: row.status,
    previewUrl: row.preview_url || undefined,
    downloadToken: row.download_token || undefined,
    fullAudioUrl: row.full_audio_url || undefined,
    source: row.source,
    createdAt: row.created_at,
  };
}

// ─── Vendas (fonte de verdade de receita -- gravado toda vez que a Ticto
// confirma pagamento, independente do produto) ───

async function refundSale({ hash, productType }) {
  if (!hash) return;
  await pool.query(`UPDATE sales SET reembolsada_em = now() WHERE hash = $1 AND ($2::text IS NULL OR product_type = $2)`, [hash, productType]);
}

async function recordSale({ productType, valueCents, email, campaignId, hash }) {
  try {
    await pool.query(
      `INSERT INTO sales (product_type, value_cents, email, campaign_id, hash) VALUES ($1,$2,$3,$4,$5)`,
      [productType, valueCents, (email || '').toLowerCase().trim() || null, campaignId || null, hash || null]
    );
  } catch (err) {
    console.error('[db] Erro ao registrar venda:', err.message);
  }
}

// Resumo de vendas: total geral + quebra por produto, para hoje / 7 dias / 30 dias / total
async function getSalesSummary() {
  const periods = {
    hoje: `created_at >= date_trunc('day', now())`,
    dias7: `created_at >= now() - interval '7 days'`,
    dias30: `created_at >= now() - interval '30 days'`,
    total: `true`,
  };

  const summary = {};
  for (const [key, whereClause] of Object.entries(periods)) {
    const result = await pool.query(
      `SELECT product_type, COUNT(*)::int AS count, SUM(value_cents)::int AS total_cents
       FROM sales WHERE reembolsada_em IS NULL AND ${whereClause} GROUP BY product_type`
    );
    const byProduct = {};
    let totalCount = 0, totalCents = 0;
    for (const row of result.rows) {
      byProduct[row.product_type] = { count: row.count, totalCents: row.total_cents };
      totalCount += row.count;
      totalCents += row.total_cents;
    }
    summary[key] = { byProduct, totalCount, totalCents };
  }
  return summary;
}

// Série diária de vendas dos últimos N dias (para gráfico simples)
async function getDailySales(days = 14) {
  const safeDays = Math.max(1, Math.min(90, parseInt(days, 10) || 14)); // sanitiza -- evita injeção via interval
  const result = await pool.query(
    `SELECT date_trunc('day', created_at) AS day, COUNT(*)::int AS count, SUM(value_cents)::int AS total_cents
     FROM sales
     WHERE reembolsada_em IS NULL AND created_at >= now() - ($1 || ' days')::interval
     GROUP BY day ORDER BY day ASC`,
    [safeDays]
  );
  return result.rows;
}

module.exports = {
  pool,
  initSchema,
  grantCredits,
  getCredits,
  consumeCredit,
  createVideoRequest,
  markVideoRequestPaid,
  getVideoRequestsByStatus,
  getVideoRequestByRequestId,
  getVideoRequestsByEmail,
  updateVideoRequestStatus,
  saveOrder,
  getOrder,
  getOrderByEmail,
  getAbandonedPreviews,
  grantVipAccess,
  checkVipStatus,
  countVipUsageThisYear,
  markRecoveryEmailSent,
  orderRowToMemoryFormat,
  updateOrderContact,
  getPendingLeadsWithPhone,
  getRecentOrderCount,
  createLetter,
  getLetter,
  markLetterPaid,
  createReview,
  hasReviewForOrder,
  getApprovedReviews,
  getReviewStats,
  recordSale,
  refundSale,
  getSalesSummary,
  getDailySales,
};
