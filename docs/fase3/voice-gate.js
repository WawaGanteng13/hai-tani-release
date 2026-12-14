// Gate VN Hai Tani: validasi /api/wa-media + perilaku jujur tanpa ucapan.
// - kind/format salah -> 400/413 deterministik.
// - Nada non-ujaran -> TANPA voiceReply + balasan jujur (berlaku dengan/tanpa
//   kunci AI: tanpa kunci transkripsi gagal, dengan kunci ANTI-KARANGAN
//   mengembalikan transkrip kosong — keduanya jujur, tanpa VN palsu).
// Pakai: node docs/fase3/voice-gate.js [baseUrl]
// FORWARD_SECRET via env (wajib). Tanpa dependensi.
import http from 'http';
import https from 'https';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const BASE = process.argv[2] || 'http://127.0.0.1:3000';
const DIR = path.dirname(fileURLToPath(import.meta.url));
const FS = (process.env.FORWARD_SECRET || '').trim();
if (!FS) { console.error('FORWARD_SECRET env wajib diisi'); process.exit(2); }

function post(apiPath, body, extraHeaders = {}) {
  return new Promise((resolve) => {
    const u = new URL(apiPath, BASE);
    const lib = u.protocol === 'https:' ? https : http;
    const payload = Buffer.from(JSON.stringify(body));
    const r = lib.request(u, {
      method: 'POST', timeout: 60000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length, 'x-tani-forward-secret': FS, ...extraHeaders },
    }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => {
        let json = {};
        try { json = JSON.parse(b); } catch { /* kosong */ }
        resolve({ code: res.statusCode, json });
      });
    });
    r.on('timeout', () => { r.destroy(); resolve({ code: 'timeout', json: {} }); });
    r.on('error', () => resolve({ code: 'error', json: {} }));
    r.write(payload);
    r.end();
  });
}

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} :: ${String(detail || '').slice(0, 250)}`); }
}

const TANI = '6281110001001';

// 1. kind tak dikenal -> 400.
let r = await post('/api/wa-media', { kind: 'video', base64: 'AAAA', senderPhone: TANI });
check('kind-400', r.code === 400 && /kind harus/.test(r.json.error || ''), r.code + ' ' + (r.json.error || ''));
// 2. tanpa base64 -> 400.
r = await post('/api/wa-media', { kind: 'voice', senderPhone: TANI });
check('base64-400', r.code === 400 && /base64/.test(r.json.error || ''), r.code + ' ' + (r.json.error || ''));
// 3. nada non-ujaran -> jujur, tanpa voiceReply (kunci ada/tidak sama saja).
const tone = fs.readFileSync(path.join(DIR, 'fixtures', 'nada-uji.wav')).toString('base64');
r = await post('/api/wa-media', { kind: 'voice', base64: tone, mimeType: 'audio/wav', senderPhone: TANI, waId: 'gate-vn-1' });
const honest = /tersimpan|jelas/.test(r.json.reply || '');
check('nada-jujur', r.code === 200 && r.json.ok === false && !r.json.voiceReply && honest, r.code + ' ' + (r.json.reply || '').slice(0, 150));

console.log(`\nringkas: ${pass} lolos, ${fail} gagal`);
process.exit(fail ? 1 : 0);
