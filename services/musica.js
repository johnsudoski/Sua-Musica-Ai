/**
 * Gerador de áudio. Dois fornecedores com a mesma interface:
 *   kie       -> KIE_API_KEY       (cerca de US$ 0,06 por geração, 2 versões)
 *   apiframe  -> APIFRAME_API_KEY  (cerca de US$ 0,11 por geração, 2 versões)
 * Usa o kie quando a chave existe; MUSIC_PROVIDER força um deles.
 * Se o primeiro falhar ao INICIAR, tenta o outro. Depois de iniciado não troca,
 * para nunca pagar duas vezes pela mesma música.
 */
const axios = require('axios');

const json = h => ({ ...h, 'Content-Type': 'application/json' });

const kie = {
  ativo: () => !!process.env.KIE_API_KEY,
  h: () => json({ Authorization: `Bearer ${process.env.KIE_API_KEY}` }),
  async iniciar({ letra, titulo, estilo, voz, instrumental }) {
    const { data } = await axios.post('https://api.kie.ai/api/v1/jobs/createTask', {
      model: 'ai-music-api/generate',
      input: {
        custom_mode: true, instrumental: !!instrumental, model: process.env.KIE_MODEL || 'V6',
        title: titulo.slice(0, 80), style: estilo.slice(0, 1000),
        ...(instrumental ? {} : { lyrics: letra.slice(0, 5000), vocal_gender: voz === 'masculino' ? 'm' : 'f' }),
      },
    }, { headers: this.h(), timeout: 30000 });
    // O kie responde HTTP 200 mesmo quando falha: o que vale é o campo code.
    if (data.code !== 200 || !data.data?.taskId) throw falha(`kie ${data.code}: ${data.msg}`, data.code === 402);
    return data.data.taskId;
  },
  async consultar(id) {
    const { data } = await axios.get('https://api.kie.ai/api/v1/jobs/recordInfo', { params: { taskId: id }, headers: this.h(), timeout: 15000 });
    const d = data.data || {};
    if (d.state === 'fail') return { status: 'erro', erro: d.failMsg || 'falha no gerador' };
    if (d.state !== 'success') return { status: 'gerando' };
    let r = d.response;
    if (!r && d.resultJson) r = JSON.parse(d.resultJson);
    const lista = r?.data || r?.response?.data || [];
    return pronto(lista.map(t => ({ url: t.audio_url || t.audioUrl, duracao: t.duration })));
  },
};

const apiframe = {
  ativo: () => !!process.env.APIFRAME_API_KEY,
  h: () => json({ 'x-api-key': process.env.APIFRAME_API_KEY }),
  async iniciar({ letra, titulo, estilo, voz, instrumental }) {
    try {
      const { data } = await axios.post('https://api.apiframe.ai/v2/music/generate', {
        model: 'suno', prompt: instrumental ? estilo : letra.slice(0, 5000),
        sunoParams: {
          custom_mode: true, instrumental: !!instrumental, title: titulo.slice(0, 80), style: estilo.slice(0, 1000),
          model_version: process.env.APIFRAME_MODEL || 'V5_5',
          ...(instrumental ? {} : { vocal_gender: voz === 'masculino' ? 'm' : 'f' }),
        },
      }, { headers: this.h(), timeout: 30000 });
      if (!data.jobId) throw falha('apiframe não devolveu jobId');
      return data.jobId;
    } catch (e) {
      if (!e.response) throw e;
      const txt = JSON.stringify(e.response.data || {}).slice(0, 300);
      throw falha(`apiframe ${e.response.status}: ${txt}`, e.response.status === 402 || /credit/i.test(txt));
    }
  },
  async consultar(id) {
    const { data } = await axios.get(`https://api.apiframe.ai/v2/jobs/${id}`, { headers: this.h(), timeout: 15000 });
    if (data.status === 'FAILED' || data.status === 'ERROR') return { status: 'erro', erro: data.error || 'falha no gerador' };
    if (data.status !== 'COMPLETED') return { status: 'gerando' };
    return pronto((data.result?.tracks || []).map(t => ({ url: t.audioUrl, duracao: t.duration })));
  },
};

// Só para teste local: devolve um dos exemplos como se fosse a música gerada.
const teste = {
  ativo: () => process.env.MUSIC_PROVIDER === 'teste',
  async iniciar() { return String(Date.now()); },
  async consultar(id) {
    if (Date.now() - Number(id) < 4000) return { status: 'gerando' };
    return pronto(['tereza', 'pedro'].map(n => ({ url: `http://localhost:${process.env.PORT}/audio/${n}.mp3`, duracao: 200 })));
  },
};

const FORNECEDORES = { kie, apiframe, teste };

function falha(msg, semCredito) { const e = new Error(msg); e.semCredito = !!semCredito; return e; }
function pronto(faixas) {
  const ok = faixas.filter(f => /^https?:\/\//.test(f.url || ''));
  return ok.length ? { status: 'pronto', faixas: ok } : { status: 'erro', erro: 'gerador terminou sem áudio' };
}

function ordem() {
  const forcado = process.env.MUSIC_PROVIDER;
  const nomes = forcado ? [forcado, 'kie', 'apiframe'] : ['kie', 'apiframe'];
  return [...new Set(nomes)].filter(n => n !== 'teste' || forcado === 'teste').filter(n => FORNECEDORES[n]?.ativo());
}

/** Inicia a geração e devolve um id no formato "fornecedor:id". */
async function iniciar(pedido) {
  const nomes = ordem();
  if (!nomes.length) throw falha('nenhum gerador de música configurado');
  let ultimo, semCredito = true;
  for (const n of nomes) {
    try { return `${n}:${await FORNECEDORES[n].iniciar(pedido)}`; }
    catch (e) { console.error(`[musica] ${n} não iniciou: ${e.message}`); ultimo = e; semCredito &&= !!e.semCredito; }
  }
  ultimo.semCredito = semCredito;
  throw ultimo;
}

/** { status: 'gerando' | 'pronto' | 'erro', faixas?, erro? } */
async function consultar(id) {
  const i = id.indexOf(':');
  const nome = i > 0 ? id.slice(0, i) : 'apiframe'; // ids antigos não têm prefixo
  return FORNECEDORES[nome].consultar(i > 0 ? id.slice(i + 1) : id);
}

async function esperar(id, maxSegundos = 420) {
  const fim = Date.now() + maxSegundos * 1000;
  while (Date.now() < fim) {
    await new Promise(r => setTimeout(r, 8000));
    let r;
    try { r = await consultar(id); } catch (e) { console.warn('[musica] consulta falhou, repetindo:', e.message); continue; }
    if (r.status === 'pronto') return r.faixas;
    if (r.status === 'erro') throw new Error(r.erro);
  }
  throw new Error(`a geração passou de ${maxSegundos}s`);
}

async function saldo() {
  const out = {};
  if (kie.ativo()) out.kie = await axios.get('https://api.kie.ai/api/v1/chat/credit', { headers: kie.h(), timeout: 10000 }).then(r => r.data?.data ?? null).catch(() => null);
  if (apiframe.ativo()) out.apiframe = await axios.get('https://api.apiframe.ai/v2/me', { headers: apiframe.h(), timeout: 10000 }).then(r => r.data?.team?.credits ?? null).catch(() => null);
  return out;
}

module.exports = { iniciar, consultar, esperar, saldo, ordem };
