/**
 * Vídeo vertical com a letra subindo sobre uma imagem, feito com o ffmpeg do
 * próprio servidor. Substitui o Creatomate no Kit: custo zero por vídeo.
 */
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ARTE = path.join(__dirname, '..', 'arte');
const bin = n => { try { execSync(`${n} -version`, { stdio: 'ignore' }); return n; } catch { return require('@ffmpeg-installer/ffmpeg').path; } };

const limpa = s => s.replace(/[{}\\]/g, '').trim();
const tempo = s => { const c = Math.round(s * 100); return `${Math.floor(c / 360000)}:${String(Math.floor(c / 6000) % 60).padStart(2, '0')}:${String(Math.floor(c / 100) % 60).padStart(2, '0')}.${String(c % 100).padStart(2, '0')}`; };

function rodar(args, cwd) {
  return new Promise((ok, erro) => {
    const p = spawn(bin('ffmpeg'), args, { cwd });
    let log = '';
    p.stderr.on('data', d => { log = (log + d).slice(-4000); });
    p.on('error', erro);
    p.on('close', c => (c === 0 ? ok(log) : erro(new Error(`ffmpeg ${c}: ${log.slice(-400)}`))));
  });
}

async function duracaoDe(audio) {
  const log = await rodar(['-i', audio, '-f', 'null', '-']);
  const m = [...log.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].pop();
  return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : 180;
}

async function criarVideo({ audio, letra, titulo, nome, fundo = 'natal' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'letra-'));
  try {
    const total = await duracaoDe(audio);
    const linhas = letra.split('\n').map(l => (/^\s*\[.*\]\s*$/.test(l) ? '' : limpa(l))).join('\n').replace(/\n{3,}/g, '\n\n').trim().split('\n');
    // Quebras longas viram duas linhas: conta para a altura do texto.
    const altura = linhas.reduce((s, l) => s + (l ? Math.ceil(l.length / 33) * 42 : 21), 0);
    const ini = 5, fim = total - 1;
    const ass = `[Script Info]
ScriptType: v4.00+
PlayResX: 720
PlayResY: 1280
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV
Style: Letra,Figtree SemiBold,42,&H00FFFFFF,&H90000000,&H90000000,1,1,2,1,8,60,60,0
Style: Titulo,Figtree SemiBold,58,&H00FFFFFF,&H90000000,&H90000000,1,1,3,1,5,60,60,0

[Events]
Format: Layer, Start, End, Style, Text
Dialogue: 0,${tempo(0)},${tempo(ini + 1)},Titulo,{\\fad(400,900)}${limpa(titulo)}\\N{\\fs38}para ${limpa(nome === 'sua família' ? 'a nossa família' : nome)}
Dialogue: 0,${tempo(ini)},${tempo(fim)},Letra,{\\move(360,1000,360,${Math.round(560 - altura)})\\clip(0,150,720,1180)}${linhas.join('\\N')}
`;
    fs.writeFileSync(path.join(dir, 'l.ass'), ass);
    fs.copyFileSync(path.join(ARTE, `${fs.existsSync(path.join(ARTE, `${fundo}.jpg`)) ? fundo : 'geral'}.jpg`), path.join(dir, 'f.jpg'));
    fs.copyFileSync(path.join(ARTE, 'Figtree-SemiBold.ttf'), path.join(dir, 'fonte.ttf'));
    await rodar(['-y', '-loop', '1', '-framerate', '20', '-i', 'f.jpg', '-i', path.resolve(audio),
      '-vf', 'scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,ass=l.ass:fontsdir=.',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '27', '-pix_fmt', 'yuv420p', '-threads', '2',
      '-c:a', 'aac', '-b:a', '128k', '-t', String(total), '-movflags', '+faststart', 'v.mp4'], dir);
    return fs.readFileSync(path.join(dir, 'v.mp4'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

module.exports = { criarVideo };
