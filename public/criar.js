/* Criação: quiz, letra, prévia e compra. O andamento fica salvo no aparelho. */
const FIM_NATAL = Date.parse('2026-12-24T18:00:00-03:00');
const NATAL = Date.now() < FIM_NATAL && params.get('modo') !== 'sempre';
const KIT = NATAL ? 'Kit Ceia' : 'Kit Presente';

// Cada anúncio pode abrir a página já falando da pessoa certa: ?para=mae
const CHAMADAS = {
  familia: 'Crie a música de Natal da sua família',
  mae: 'Crie uma música com o nome da sua mãe',
  pai: 'Crie uma música com o nome do seu pai',
  avo: 'Crie uma música com o nome da vó e dos netos',
  filho: 'Crie uma música com o nome do seu filho ou da sua filha',
  esposo: 'Crie a música da história de vocês dois',
  memoria: 'Crie uma música para quem faz falta na mesa',
  gospel: 'Crie uma canção de gratidão com o nome da sua família',
};
const para = params.get('para');
if (!NATAL) {
  document.body.classList.remove('natal');
  $$('.so-natal').forEach(e => { e.hidden = true; });
  $$('.so-sempre').forEach(e => { e.hidden = false; });
  $('#titulo').textContent = 'Crie uma música com o nome de quem você ama';
  $('#fimT').textContent = 'Uma história sua, cantada do começo ao fim';
  $('#lFalta').textContent = 'Um jeito ou uma mania da pessoa (opcional)';
  $('#exFalta').textContent = 'Uma frase que ela sempre diz, uma comida, um apelido.';
  $('#exLemb').textContent = 'Exemplo: toda sexta ela fazia bolinho de chuva e chamava a rua inteira.';
  $$('.nomeKit').forEach(e => { e.textContent = KIT; });
}
if (CHAMADAS[para] && (NATAL || para !== 'familia')) $('#titulo').textContent = CHAMADAS[para];

const UTM = {};
['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'].forEach(k => { const v = params.get(k); if (v) UTM[k] = v; });
if (Object.keys(UTM).length) guarda.por('utm', UTM);

let r = guarda.ler('rascunho') || { nomes: [] };
let pedido = /^[0-9a-f-]{36}$/i.test(params.get('pedido') || '') ? params.get('pedido') : guarda.ler('pedido');
let atual = null, espiando = null, emailPedido = '';
const parar = () => { clearTimeout(espiando); clearInterval(espiando); };

// Uma marca por passo, para ver onde as pessoas desistem (Meta e Clarity).
const medidas = new Set();
function medir(passo) {
  if (medidas.has(passo)) return;
  medidas.add(passo);
  fbq('trackCustom', 'Passo', { passo });
  if (window.clarity) clarity('event', 'passo_' + passo);
}

function mostrar(n, rolar = true) {
  atual = String(n);
  $$('.etapa').forEach(e => { e.hidden = e.dataset.etapa !== atual; });
  $$('.etapa .erro').forEach(e => { e.textContent = ''; });
  medir(atual);
  if (!rolar) return;
  $('#criar').scrollIntoView({ block: 'start' });
  const t = $(`[data-etapa="${atual}"] h2`);
  if (t) { t.tabIndex = -1; t.focus({ preventScroll: true }); }
}
const erro = m => { $(`[data-etapa="${atual}"] .erro`).textContent = m; };
const salvar = () => guarda.por('rascunho', r);
const espera = (t, d, rolar) => { $('#espT').textContent = t; $('#espD').textContent = d; mostrar('espera', rolar); };

/* 1. nomes */
function pintarNomes() {
  $('#nomes').replaceChildren(...r.nomes.map((n, i) => {
    const li = document.createElement('li'), b = document.createElement('button');
    b.type = 'button'; b.textContent = n + '  ×'; b.setAttribute('aria-label', 'Tirar ' + n);
    b.onclick = () => { r.nomes.splice(i, 1); salvar(); pintarNomes(); };
    li.append(b); return li;
  }));
}
function incluir() {
  const novos = $('#nome').value.split(',').map(s => s.trim()).filter(Boolean);
  if (!novos.length) return;
  r.nomes = [...new Set([...r.nomes, ...novos])].slice(0, 8);
  if (!r.comecou) { r.comecou = 1; fbq('trackCustom', 'ComecouQuiz'); }
  $('#nome').value = ''; erro(''); salvar(); pintarNomes();
}
$('[data-etapa="1"]').addEventListener('submit', e => { e.preventDefault(); incluir(); $('#nome').focus(); });
$('[data-seguir]').addEventListener('click', () => {
  incluir();
  if (!r.nomes.length) { erro('Digite pelo menos um nome.'); return $('#nome').focus(); }
  mostrar(2);
});

/* 2. para quem */
$$('[name=relacao]').forEach(i => i.addEventListener('change', () => { r.relacao = i.value; salvar(); }));
$('[data-etapa="2"]').addEventListener('submit', e => {
  e.preventDefault();
  if (!$('[name=relacao]:checked')) return erro('Escolha uma opção.');
  r.de = $('#de').value.trim(); salvar();
  $('#tHist').textContent = r.nomes.length > 1 || r.relacao === 'memoria' ? 'Conte uma história de vocês' : `Conte uma história com ${r.nomes[0]}`;
  mostrar(3);
});

/* 3. história */
$('[data-etapa="3"]').addEventListener('submit', e => {
  e.preventDefault();
  r.lembranca = $('#lembranca').value.trim(); r.falta = $('#falta').value.trim(); salvar();
  if (r.lembranca.length < 20) return erro('Conte um pouco mais. Uma ou duas frases já bastam.');
  mostrar(4);
});

/* 4. som e e-mail */
$('[data-etapa="4"]').addEventListener('submit', async e => {
  e.preventDefault();
  r.genero = $('[name=genero]:checked').value; r.voz = $('[name=voz]:checked').value; r.email = $('#email').value.trim(); salvar();
  if (!/^\S+@\S+\.\S{2,}$/.test(r.email)) return erro('Confira o e-mail. A música vai para ele.');
  espera('Escrevendo a letra', 'Leva cerca de 20 segundos. Depois você lê e muda o que quiser.');
  try {
    const d = await api('/api/letra', {
      nomes: r.nomes, de: r.de, relacao: r.relacao || 'familia', genero: r.genero, voz: r.voz, email: r.email,
      ocasiao: r.relacao === 'memoria' ? 'homenagem' : NATAL ? 'natal' : r.relacao === 'esposo' ? 'amor' : 'gratidao',
      memoria: r.lembranca + (r.falta ? `\nNão pode faltar: ${r.falta}` : ''), fbp: cookie('_fbp'), fbc: cookie('_fbc'),
    });
    pedido = d.orderId; guarda.por('pedido', pedido);
    fbq('track', 'Lead', {}, { eventID: pedido + '-lead' });
    verLetra(d);
  } catch (x) { mostrar(4); erro(x.message); }
});

/* letra: o gerador entende as marcações em inglês; a pessoa lê em português */
const MARCAS = [['Verse 1', 'Verso 1'], ['Verse 2', 'Verso 2'], ['Chorus', 'Refrão'], ['Bridge', 'Ponte']];
const trocar = (t, de, pra) => t.replace(/^\[(.*)\]\s*$/gm, (tudo, m) => { const p = MARCAS.find(x => x[de] === m.trim()); return p ? `[${p[pra]}]` : tudo; });
const letraFinal = () => trocar($('#letraTexto').value, 1, 0);
function verLetra(d, rolar) {
  $('#letraTitulo').textContent = d.titulo;
  $('#letraTexto').value = trocar(d.letra, 0, 1);
  mostrar('letra', rolar);
}
$('#btnAjustar').addEventListener('click', async e => {
  const ajuste = $('#pedidoAjuste').value.trim();
  if (ajuste.length < 3) return erro('Escreva o que você quer mudar.');
  const b = e.target; b.disabled = true; b.textContent = 'Reescrevendo'; erro('');
  try { const d = await api(`/api/pedido/${pedido}/ajustar`, { ajuste, letra: letraFinal() }); $('#pedidoAjuste').value = ''; verLetra(d); }
  catch (x) { erro(x.message); }
  b.disabled = false; b.textContent = 'Reescrever';
});
$('[data-etapa="letra"]').addEventListener('submit', async e => {
  e.preventDefault();
  const letra = letraFinal();
  espera('Chamando a banda', 'Só um instante.');
  try { await api(`/api/pedido/${pedido}/cantar`, { letra }); fbq('trackCustom', 'AprovouLetra'); acompanhar(); }
  catch (x) { mostrar('letra'); erro(x.message); }
});

/* acompanhamento */
async function acompanhar(rolar = true) {
  parar();
  let d;
  try { d = await api(`/api/pedido/${pedido}`); }
  catch (x) {
    if (x.http === 404) return comecar();
    if (!atual) mostrar(1, false);
    espiando = setTimeout(() => acompanhar(false), 8000); return;
  }
  if (d.pago) { location.href = '/obrigado'; return; }
  if (d.status === 'letra_pronta') return verLetra(d, rolar);
  if (d.status === 'generating_preview') {
    const t = 'A música está sendo gravada';
    if (atual !== 'espera' || $('#espT').textContent !== t) espera(t, 'Leva alguns minutos. Pode sair e voltar por este mesmo celular: ela fica guardada aqui.', rolar);
    espiando = setTimeout(() => acompanhar(false), 7000); return;
  }
  if (d.status === 'preview_ready' && d.versoes) return verPrevia(d);
  if (d.status === 'error') return mostrar('falhou', rolar);
  comecar();
}
function comecar() { guarda.por('pedido', null); pedido = null; mostrar(1, false); }
$('#btnDeNovo').addEventListener('click', async () => {
  espera('Chamando a banda', 'Só um instante.');
  try { await api(`/api/pedido/${pedido}/cantar`, {}); acompanhar(); }
  catch (x) { $('#falhaD').textContent = x.message; mostrar('falhou'); }
});

/* prévia e compra */
function verPrevia(d) {
  $('#previaT').textContent = d.titulo;
  if (d.versoes < 2) $('#previaD').textContent = 'Ouça 45 segundos de graça. Comprando, você leva a música completa.';
  $('#versoes').replaceChildren(...Array.from({ length: d.versoes }, (_, i) => {
    const v = document.createElement('div'), p = document.createElement('p'), a = document.createElement('audio');
    v.className = 'versao'; p.textContent = d.versoes > 1 ? `Versão ${i + 1}` : 'Trecho da música';
    a.controls = true; a.preload = i ? 'none' : 'auto'; a.src = `/api/pedido/${pedido}/previa/${i + 1}`;
    a.addEventListener('play', () => $$('audio').forEach(o => { if (o !== a) o.pause(); }));
    v.append(p, a); return v;
  }));
  mostrar('previa');
  if (guarda.ler('ouviu') !== pedido) { guarda.por('ouviu', pedido); fbq('track', 'ViewContent', { content_name: 'Prévia' }); }
  emailPedido = d.email || r.email || '';
  parar();
  espiando = setInterval(async () => {
    if (document.hidden) return;
    const n = await api(`/api/pedido/${pedido}`).catch(() => null);
    if (n && n.pago) location.href = '/obrigado';
  }, 12000);
}
$$('[data-comprar]').forEach(b => b.addEventListener('click', () => {
  const kit = b.dataset.comprar === 'kit';
  const u = new URL(kit ? 'https://checkout.ticto.app/OD8AA1433' : 'https://checkout.ticto.app/OD11F0BEB');
  const utm = guarda.ler('utm') || {};
  Object.entries(utm).forEach(([k, v]) => { if (k !== 'utm_campaign') u.searchParams.set(k, v); });
  // utm_campaign leva o número do pedido: é por ele que a venda encontra a música.
  // A campanha do anúncio vai em src.
  u.searchParams.set('utm_campaign', pedido);
  if (utm.utm_campaign) u.searchParams.set('src', utm.utm_campaign);
  if (emailPedido) u.searchParams.set('email', emailPedido);
  fbq('track', 'InitiateCheckout', { value: kit ? 39.9 : 19.9, currency: 'BRL', content_name: kit ? 'Kit' : 'Música' }, { eventID: `${pedido}-checkout-${b.dataset.comprar}` });
  guarda.por('pedido', pedido);
  setTimeout(() => { location.href = u; }, 250);
}));

$$('[data-voltar]').forEach(b => b.addEventListener('click', () => mostrar(Number(atual) - 1)));
$$('[data-novo]').forEach(b => b.addEventListener('click', () => {
  parar();
  guarda.por('pedido', null); pedido = null;
  r = { nomes: [], email: r.email, de: r.de }; salvar();
  $$('[name=relacao]').forEach(i => { i.checked = false; });
  preencher(); mostrar(1);
}));

/* vídeo de vendas no Natal; depois do Natal, a demonstração da página */
const filme = $('#filme'), btnPlay = $('#btnPlay');
if (!NATAL) {
  filme.src = '/como-funciona.mp4?v=2'; filme.poster = '/como-funciona.jpg';
  $('#veja').textContent = 'Ver como funciona em 30 segundos'; $('#playTxt').textContent = 'Ver como funciona';
}
const marcosVistos = new Set();
btnPlay.addEventListener('click', () => {
  btnPlay.hidden = true; filme.controls = true;
  filme.play().catch(() => { btnPlay.hidden = false; filme.controls = false; });
  filme.focus();
  if (!marcosVistos.has(0)) { marcosVistos.add(0); fbq('trackCustom', 'VideoPlay'); if (window.clarity) clarity('event', 'video_play'); }
});
filme.addEventListener('timeupdate', () => {
  [25, 50, 75, 95].forEach(m => {
    if (marcosVistos.has(m) || !filme.duration || filme.currentTime / filme.duration * 100 < m) return;
    marcosVistos.add(m); fbq('trackCustom', 'VideoVisto', { parte: m }); if (window.clarity) clarity('event', 'video_' + m);
  });
});
filme.addEventListener('ended', () => {
  filme.controls = false; btnPlay.hidden = false; $('#playTxt').textContent = 'Ver de novo'; filme.currentTime = 0;
});
document.addEventListener('play', e => {
  if (e.target === filme) $$('audio').forEach(x => x.pause()); else if (e.target.tagName === 'AUDIO') filme.pause();
}, true);

function preencher() {
  pintarNomes();
  $('#de').value = r.de || ''; $('#lembranca').value = r.lembranca || ''; $('#falta').value = r.falta || ''; $('#email').value = r.email || '';
  [['relacao', r.relacao], ['genero', r.genero], ['voz', r.voz]].forEach(([n, v]) => { const i = v && $(`[name=${n}][value=${v}]`); if (i) i.checked = true; });
}
if (!r.relacao && CHAMADAS[para]) r.relacao = para === 'gospel' ? 'familia' : para;
if (!r.genero && para === 'gospel') r.genero = 'gospel';
preencher();
if (pedido) { guarda.por('pedido', pedido); acompanhar(params.has('pedido')); } else mostrar(1, false);
