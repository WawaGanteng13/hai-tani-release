// F2: bandingkan *_db.json vs koleksi Firestore (baca-saja, semua koleksi).
// Keluar 0 bila identik (abaikan updatedAt), 1 bila ada selisih.
// Pakai: DATA_DIR=... [FIRESTORE_EMULATOR_HOST=...] node scripts/firestore-compare.cjs
const { Firestore } = require('@google-cloud/firestore');
const fs = require('fs');
const path = require('path');

const TABLES = [
  ['farmers_db.json', 'farmers'], ['admins_db.json', 'admins'], ['suppliers_db.json', 'suppliers'],
  ['cash_db.json', 'cash'], ['stock_db.json', 'stock'], ['hpp_db.json', 'hpp'],
  ['users_db.json', 'users'], ['komoditas_db.json', 'komoditas'], ['offers_db.json', 'offers'],
  ['feedback_db.json', 'feedback'], ['documents_db.json', 'documents'], ['fruit_db.json', 'fruit'],
  ['needs_db.json', 'needs'], ['products_db.json', 'products'], ['affiliate_db.json', 'affiliate'],
  ['events_db.json', 'events'], ['diagnosa_db.json', 'diagnosa'],
];

const deepSort = (v) => {
  if (Array.isArray(v)) return v.map(deepSort);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).sort()) {
      if (v[k] === undefined) continue;
      o[k] = deepSort(v[k]);
    }
    return o;
  }
  return v;
};
const norm = (o) => {
  const c = JSON.parse(JSON.stringify(o));
  delete c.updatedAt;
  return JSON.stringify(deepSort(c));
};
const docId = (collection, row, i) => {
  if (collection === 'users') return String(row.phone || '').replace(/[^0-9]/g, '') || 'unknown';
  if (collection === 'events') return String(row.eventId || `row-${i}`);
  return String(row.id || `row-${i}`);
};

async function main() {
  const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  const db = new Firestore({ projectId: process.env.FIRESTORE_PROJECT || undefined, databaseId: process.env.FIRESTORE_DB || 'haitani' });
  let diff = 0, checked = 0;
  for (const [file, collection] of TABLES) {
    const p = path.join(dataDir, file);
    const rows = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : [];
    const snap = await db.collection(collection).get();
    const remote = new Map();
    snap.forEach((d) => remote.set(d.id, d.data()));
    for (let i = 0; i < rows.length; i++) {
      const id = docId(collection, rows[i], i);
      const r = remote.get(id);
      if (!r) { console.log(`HILANG ${collection}/${id}`); diff++; continue; }
      if (norm(rows[i]) !== norm(r)) { console.log(`BEDA ${collection}/${id}`); diff++; }
      checked++;
    }
    for (const id of remote.keys()) {
      if (!rows.some((u, i) => docId(collection, u, i) === id)) { console.log(`LEBIH ${collection}/${id}`); diff++; }
    }
  }
  const wq = path.join(dataDir, 'waquota_db.json');
  if (fs.existsSync(wq)) {
    const d = (await db.collection('waquota').doc('current').get()).data();
    const local = JSON.parse(fs.readFileSync(wq, 'utf8'));
    if (!d || norm(d) !== norm(local)) { console.log('BEDA waquota/current'); diff++; }
    checked++;
  }
  console.log(diff === 0 ? `IDENTIK (${checked} dokumen)` : `SELISIH: ${diff}`);
  process.exit(diff ? 1 : 0);
}
main().catch((e) => { console.error('GAGAL: ' + (e.message || e)); process.exit(2); });
