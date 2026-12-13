// Simulasi chat Hai Tani: matrikspercakapan + foto via API backend langsung.
// Pakai: node docs/fase3/sim-chat.js [baseUrl]
// Server harus sudah jalan dengan DATA_DIR segar + seed-ci-users.js.
// FORWARD_SECRET via env (wajib). Tanpa dependensi (kecuali node).
// Keluar 1 bila ada kasus gagal; tulis ringkasanjalannya ke stdout.
import http from 'http';
import https from 'https';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const BASE = process.argv[2] || 'http://127.0.0.1:3106';
const DIR = path.dirname(fileURLToPath(import.meta.url));
const FS = (process.env.FORWARD_SECRET || '').trim();
if (!FS) { console.error('FORWARD_SECRET env wajib diisi'); process.exit(2); }

function post(apiPath, body, timeoutMs = 45000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const u = new URL(apiPath, BASE);
    const lib = u.protocol === 'https:' ? https : http;
    const payload = Buffer.from(JSON.stringify(body));
    const r = lib.request(u, {
      method: 'POST', timeout: timeoutMs,
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length, 'x-tani-forward-secret': FS },
    }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => {
        let json = {};
        try { json = JSON.parse(b); } catch { /* biarkan kosong */ }
        resolve({ code: res.statusCode, json, ms: Date.now() - t0 });
      });
    });
    r.on('timeout', () => { r.destroy(); resolve({ code: 'timeout', json: {}, ms: Date.now() - t0 }); });
    r.on('error', () => resolve({ code: 'error', json: {}, ms: Date.now() - t0 }));
    r.write(payload);
    r.end();
  });
}

const chat = (senderPhone, message) => post('/api/chat', { senderPhone, message });
const media = (payload) => post('/api/wa-media', payload, 90000);

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; failures.push(name); console.log(`FAIL ${name} :: ${String(detail || '').slice(0, 300)}`); }
}
function saneReply(r) {
  const t = r.json.reply;
  return r.code === 200 && typeof t === 'string' && t.trim().length > 0 && t.length <= 4000
    && !/Pelan-pelan/.test(t) // balasan throttle cooldown TIDAK dihitung lolos
    && !/undefined|null.*null/i.test(t.slice(0, 100)) && !/at .*\(.*:\d+:\d+\)/.test(t);
}
// Jeda antar-kasus minimal 4 detik agar tak kena cooldown spam per-pengirim.
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(ms, 4000)));

// Identitas: fixture seed-ci-users.js + nomor segar simulasi.
const TANI = '6281110001001'; // DONE_WEAK Kentang
const ADMIN = '+62 812-3456-7890'; // ADM-001
const SEGAR = '6270999999101';
const SEGAR2 = '6270999999102';

let r;
// 1-2 sapaan & bantuan
r = await chat(TANI, 'halo'); check('sapa-halo', saneReply(r), r.code + ' ' + (r.json.reply || '')); await sleep(1500);
r = await chat(TANI, 'bantuan'); check('bantuan-menu', saneReply(r) && /perintah|bantu|daftar|harga/i.test(r.json.reply || ''), r.json.reply); await sleep(1500);
// 3-4 harga
r = await chat(TANI, 'berapa harga cabai hari ini?'); check('harga-cabai', saneReply(r) && /cabai|rp|harga|pasar/i.test(r.json.reply || ''), r.json.reply); await sleep(1500);
r = await chat(TANI, 'berapa harga durian monthong?'); check('harga-aneh-anggun', saneReply(r), r.code + ' ' + (r.json.reply || '').slice(0, 150)); await sleep(1500);
// 5 hama bahasa bebas
r = await chat(TANI, 'daun padi menguning apa obatnya'); check('hama-bebas', saneReply(r) && r.ms < 30000, r.ms + 'ms ' + (r.json.reply || '').slice(0, 150)); await sleep(1500);
// 6-7 daftar nomor segar
r = await chat(SEGAR, 'daftar'); check('daftar-mulai', saneReply(r) && /setuju|nama|daftar/i.test(r.json.reply || ''), r.json.reply); await sleep(1500);
r = await chat(SEGAR, 'nama Budi Santoso, cabai rawit, 1 hektar, desa Sukamaju, panen 2 ton'); check('daftar-data', saneReply(r), r.code + ' ' + (r.json.reply || '').slice(0, 150)); await sleep(1500);
// 8-9 supplier
r = await chat(TANI, 'cari toko tani penjual pupuk'); check('supplier-cari', saneReply(r), r.code); await sleep(1500);
r = await chat(SEGAR2, 'daftar supplier Toko Maju Jaya, jual pupuk urea, nomor 081234567890'); check('supplier-daftar', saneReply(r), r.code + ' ' + (r.json.reply || '').slice(0, 150)); await sleep(1500);
// 10-12 ERP kas/stok/hpp
r = await chat(TANI, 'catat pengeluaran beli pupuk urea 500 ribu'); check('erp-kas', saneReply(r) && /catat|kas|rp|500/i.test(r.json.reply || ''), r.json.reply); await sleep(1500);
r = await chat(TANI, 'stok urea masuk 50 sak'); check('erp-stok', saneReply(r), r.code + ' ' + (r.json.reply || '').slice(0, 150)); await sleep(1500);
r = await chat(TANI, 'hitung hpp cabai modal 5 juta panen 1 ton'); check('erp-hpp', saneReply(r) && /hpp|modal|kilo|rp/i.test(r.json.reply || ''), r.json.reply); await sleep(1500);
// 13-15 afiliasi/langganan/kartu
r = await chat(TANI, 'katalog'); check('afiliasi-katalog', saneReply(r), r.code + ' ' + (r.json.reply || '').slice(0, 150)); await sleep(1500);
r = await chat(TANI, 'langganan'); check('langganan-info', saneReply(r) && /langganan/i.test(r.json.reply || ''), r.json.reply); await sleep(1500);
r = await chat(TANI, 'kartu saya'); check('kartu-saya', saneReply(r), r.code + ' ' + (r.json.reply || '').slice(0, 150)); await sleep(1500);
// 16-17 masukan aneh & panjang
r = await chat(TANI, 'asdf qwerty zzz'); check('gibberish-anggun', saneReply(r), r.code + ' ' + (r.json.reply || '').slice(0, 150)); await sleep(1500);
r = await chat('6270999999103', 'harga cabai '.repeat(150)); check('teks-panjang', r.code === 200 && typeof r.json.reply === 'string', r.code); await sleep(1500);
// 18 admin rekap polos -> laporan agregasi (bukan draf catat)
r = await chat(ADMIN, 'rekap'); check('admin-rekap', saneReply(r) && /Agregasi|Jumlah Petani Terdata|Rekap Database/.test(r.json.reply || ''), (r.json.reply || '').slice(0, 200)); await sleep(1500);
// 18b petani rekap polos -> klarifikasi; rekap kas -> saldo
r = await chat(TANI, 'rekap'); check('tani-rekap-klarifikasi', saneReply(r) && /Mau rekap apa/.test(r.json.reply || ''), (r.json.reply || '').slice(0, 200)); await sleep(1500);
r = await chat(TANI, 'rekap kas'); check('tani-rekap-kas', saneReply(r) && /Saldo Kas/.test(r.json.reply || ''), (r.json.reply || '').slice(0, 200)); await sleep(1500);
// 19 multi-turn nomor segar (kontinuitas state)
r = await chat(SEGAR2, 'halo'); check('multiturn-1', saneReply(r), r.code); await sleep(1500);
r = await chat(SEGAR2, 'SETUJU'); check('multiturn-2-setuju', saneReply(r), r.code + ' ' + (r.json.reply || '').slice(0, 150)); await sleep(1500);
// 20 foto nota tulis tangan
try {
  const imgPath = path.join(DIR, 'fixtures', 'nota-tulis.jpg');
  const b64 = fs.readFileSync(imgPath).toString('base64');
  r = await media({ kind: 'image', base64: b64, mimeType: 'image/jpeg', senderPhone: TANI, waId: 'sim-foto-1', caption: 'nota belanja pupuk' });
  const ok = r.code === 200 && typeof r.json.reply === 'string' && r.json.reply.trim().length > 0;
  const readsNota = /nota|tulis|rupiah|rp|pupuk|belanja|foto/i.test(r.json.reply || '');
  const noDiagTail = !/Kasus tercatat sebagai|padanan pasti|daun tua atau pucuk|Padanan referensi/.test(r.json.reply || '');
  check('foto-nota', ok && readsNota && noDiagTail, r.code + ' ' + (r.json.reply || r.json.error || '').slice(0, 250));
} catch (e) {
  check('foto-nota', false, 'fixture hilang: ' + e.message);
}

// 21-23 koreksi foto ("bukan X tapi Y") — konteks tidak boleh hilang
const K1 = '6287864771451'; // DONE_WEAK, segar di sim ini
{
  const imgPath = path.join(DIR, 'fixtures', 'nota-tulis.jpg');
  const b64 = fs.readFileSync(imgPath).toString('base64');
  r = await media({ kind: 'image', base64: b64, mimeType: 'image/jpeg', senderPhone: K1, waId: 'sim-koreksi-1', caption: 'nota belanja pupuk' });
  check('koreksi-foto-awal', r.code === 200 && /nota|pupuk|rp/i.test(r.json.reply || ''), r.code);
  await sleep(1500);
}
r = await chat(K1, 'Bukan NPK tapi SP36');
check('koreksi-deterministik', /Koreksi dicatat/.test(r.json.reply || '') && /SP36/i.test(r.json.reply || '')
  && !/belum lengkap|belum terdaftar/i.test(r.json.reply || ''), (r.json.reply || '').slice(0, 200));
await sleep(1500);
r = await chat(K1, 'bukan urea tapi ZA');
check('koreksi-berantai', /Koreksi dicatat/.test(r.json.reply || '') && /ZA/.test(r.json.reply || '') && /SP36/i.test(r.json.reply || ''), (r.json.reply || '').slice(0, 200));
await sleep(1500);
r = await chat(K1, 'maksudku yang 2 sak itu keliru, harusnya 3 sak');
check('koreksi-llm-fallback', /Koreksi dicatat/.test(r.json.reply || '') && !/belum lengkap|belum terdaftar/i.test(r.json.reply || ''), (r.json.reply || '').slice(0, 200));
await sleep(1500);
// 24 draf ERP terbuka mengalahkan konteks foto
const K2 = '62859106513135'; // DONE_WEAK, segar di sim ini
{
  const imgPath = path.join(DIR, 'fixtures', 'nota-tulis.jpg');
  const b64 = fs.readFileSync(imgPath).toString('base64');
  r = await media({ kind: 'image', base64: b64, mimeType: 'image/jpeg', senderPhone: K2, waId: 'sim-koreksi-2', caption: 'nota belanja pupuk' });
  await sleep(1500);
}
r = await chat(K2, 'catat beli pupuk');
await sleep(1500);
r = await chat(K2, 'bukan pupuk tapi urea');
check('koreksi-draf-menang', saneReply(r) && !/Koreksi dicatat/.test(r.json.reply || ''), (r.json.reply || '').slice(0, 200));

console.log(`\nringkas: ${pass} lolos, ${fail} gagal`);
if (failures.length) console.log('gagal: ' + failures.join(', '));
process.exit(fail ? 1 : 0);
