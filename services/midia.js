/**
 * Arquivos entregues ao cliente. Ficam no nosso Postgres, porque o gerador
 * apaga os áudios depois de alguns dias e o disco do servidor some a cada
 * publicação. Cada arquivo tem um token; quem tem o link, baixa.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const { pool } = require('./db');

const CACHE = path.join(__dirname, '..', 'downloads');
const DIAS = 365;

async function guardar({ orderId, nome, genero, tipo = 'musica', url, dados, token = crypto.randomBytes(24).toString('hex') }) {
  await pool.query(
    `INSERT INTO midias (token, order_id, nome, genero, tipo, url, expira_em)
     VALUES ($1,$2,$3,$4,$5,$6, now() + interval '${DIAS} days') ON CONFLICT (token) DO NOTHING`,
    [token, orderId || null, nome || null, genero || null, tipo, url || null]);
  if (dados) await pool.query('UPDATE midias SET dados = $2 WHERE token = $1', [token, dados]);
  else copiar(token, url); // segue em segundo plano; até lá o download usa a url original
  return token;
}

async function copiar(token, url, tentativas = 4) {
  for (let i = 0; i < tentativas; i++) {
    try {
      const r = await axios.get(url, { responseType: 'arraybuffer', timeout: 120000, maxContentLength: 80e6 });
      await pool.query('UPDATE midias SET dados = $2 WHERE token = $1', [token, Buffer.from(r.data)]);
      return true;
    } catch (e) {
      console.warn(`[midia] cópia falhou (${i + 1}/${tentativas}): ${e.message}`);
      await new Promise(r => setTimeout(r, 5000 * (i + 1)));
    }
  }
  return false;
}

/** Copia o que ficou só com a url (ex.: servidor reiniciou no meio). */
async function copiarPendentes() {
  const { rows } = await pool.query(`SELECT token, url FROM midias WHERE dados IS NULL AND url IS NOT NULL AND criado_em > now() - interval '13 days' AND criado_em < now() - interval '3 minutes' LIMIT 10`);
  for (const r of rows) await copiar(r.token, r.url, 1);
}

async function obter(token) {
  if (!/^[a-f0-9]{32,64}$/.test(token || '')) return null;
  const { rows } = await pool.query(
    `SELECT token, order_id, nome, genero, tipo, url, (dados IS NOT NULL) AS tem FROM midias WHERE token = $1 AND NOT revogado AND expira_em > now()`, [token]);
  return rows[0] || null;
}

const doPedido = async orderId => (await pool.query('SELECT token, tipo FROM midias WHERE order_id = $1 AND NOT revogado ORDER BY criado_em', [orderId])).rows;
/** Aceita % no fim para pegar todas as faixas de um álbum. */
const revogar = orderId => pool.query('UPDATE midias SET revogado = true WHERE order_id LIKE $1', [orderId]);

/** Caminho local do arquivo, para o Express servir com suporte a Range (iPhone exige). */
async function arquivo(m) {
  const f = path.join(CACHE, `${m.token}${m.tipo === 'video' ? '.mp4' : '.mp3'}`);
  if (fs.existsSync(f)) return f;
  let dados;
  if (m.tem) dados = (await pool.query('SELECT dados FROM midias WHERE token = $1', [m.token])).rows[0].dados;
  else if (m.url) dados = Buffer.from((await axios.get(m.url, { responseType: 'arraybuffer', timeout: 60000 })).data);
  else return null;
  const tmp = `${f}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, dados);
  fs.renameSync(tmp, f);
  return f;
}

module.exports = { guardar, obter, arquivo, doPedido, revogar, copiarPendentes, CACHE };
