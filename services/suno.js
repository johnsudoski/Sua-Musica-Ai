/**
 * Interface usada por créditos, VIP, álbum e extras: recebe os dados do
 * formulário, escreve a letra e devolve a música pronta.
 * A compra normal não passa por aqui: entrega a mesma música da prévia.
 */
const { escreverLetra, normaliza, GENERO } = require('./lyrics');
const musica = require('./musica');

async function generateFull(formData) {
  const d = normaliza(formData);
  const l = await escreverLetra(formData);
  if (l.recusa) throw new Error('letra recusada pelo conteúdo do pedido');
  const faixas = await musica.esperar(await musica.iniciar({ letra: l.letra, titulo: l.titulo, estilo: estiloDe(d), voz: d.voz }));
  return { audioUrl: faixas[0].url, faixas, lyrics: l.letra };
}

async function generateInstrumental(formData) {
  const d = normaliza(formData);
  const faixas = await musica.esperar(await musica.iniciar({ instrumental: true, letra: '', titulo: `Instrumental para ${d.nomes[0] || 'você'}`, estilo: estiloDe(d) }));
  return { audioUrl: faixas[0].url };
}

const estiloDe = d => `${GENERO[d.genero].tags}, introdução curta, português do Brasil`;

module.exports = { generateFull, generateInstrumental, estiloDe };
