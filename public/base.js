/* Pixel, Clarity e utilidades comuns às páginas novas. */
!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');
fbq('init','1333066069024820');fbq('track','PageView');
(function(c,l,a,r,i,t,y){c[a]=c[a]||function(){(c[a].q=c[a].q||[]).push(arguments)};t=l.createElement(r);t.async=1;t.src="https://www.clarity.ms/tag/"+i;y=l.getElementsByTagName(r)[0];y.parentNode.insertBefore(t,y)})(window,document,"clarity","script","xm2zpgivms");

const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => [...(r || document).querySelectorAll(s)];
const params = new URLSearchParams(location.search);
const guarda = {
  ler(k) { try { return JSON.parse(localStorage.getItem('sm_' + k)); } catch { return null; } },
  por(k, v) { try { v == null ? localStorage.removeItem('sm_' + k) : localStorage.setItem('sm_' + k, JSON.stringify(v)); } catch {} },
};
const cookie = n => (document.cookie.match('(?:^|; )' + n + '=([^;]*)') || [])[1];
async function api(url, corpo) {
  let r;
  try { r = await fetch(url, corpo ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) } : {}); }
  catch { throw new Error('Sem conexão. Confira a internet e tente de novo.'); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error || 'Não conseguimos agora. Tente de novo em instantes.'), { http: r.status });
  return d;
}
/* Compra: marca uma vez por pedido, com o mesmo id do aviso do servidor (a Meta junta os dois). */
function marcarCompra(id, produto) {
  const feitos = guarda.ler('compras') || [];
  if (!id || feitos.includes(id)) return;
  guarda.por('compras', [...feitos, id].slice(-20));
  fbq('track', 'Purchase', { value: produto === 'kit' ? 39.9 : 19.9, currency: 'BRL', content_name: produto === 'kit' ? 'Kit' : 'Música' }, { eventID: id + '-purchase' });
}
