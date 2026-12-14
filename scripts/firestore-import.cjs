// F2: impor *_db.json -> koleksi Firestore (id stabil per koleksi).
// Pakai: DATA_DIR=... [FIRESTORE_EMULATOR_HOST=127.0.0.1:8080] node scripts/firestore-import.cjs
// Emulator untuk uji; tanpa EMULATOR_HOST memakai ADC project.
// Dilewati: sheets_queue (antrean efemeral), training/, uploads/, .session-key.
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

const deepClean = (v) => {
  if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : deepClean(x)));
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      if (x === undefined) continue;
      o[k] = deepClean(x);
    }
    return o;
  }
  return v;
};

const docId = (collection, row, i) => {
  if (collection === 'users') return String(row.phone || '').replace(/[^0-9]/g, '') || 'unknown';
  if (collection === 'events') return String(row.eventId || `row-${i}`);
  return String(row.id || `row-${i}`);
};

async function main() {
  const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  const db = new Firestore({ projectId: process.env.FIRESTORE_PROJECT || undefined, databaseId: process.env.FIRESTORE_DB || 'haitani' });
  let total = 0;
  for (const [file, collection] of TABLES) {
    const p = path.join(dataDir, file);
    if (!fs.existsSync(p)) continue;
    const rows = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!Array.isArray(rows) || rows.length === 0) continue;
    for (let i = 0; i < rows.length; i += 400) {
      const batch = db.batch();
      for (let j = i; j < Math.min(i + 400, rows.length); j++) {
        batch.set(db.collection(collection).doc(docId(collection, rows[j], j)), deepClean({ ...rows[j] }), { merge: true });
      }
      await batch.commit();
    }
    total += rows.length;
    console.log(`${collection}: ${rows.length}`);
  }
  // waquota: objek tunggal -> dokumen current.
  const wq = path.join(dataDir, 'waquota_db.json');
  if (fs.existsSync(wq)) {
    await db.collection('waquota').doc('current').set(deepClean(JSON.parse(fs.readFileSync(wq, 'utf8'))), { merge: true });
    console.log('waquota: 1');
  }
  console.log(`total ${total} dokumen -> ${process.env.FIRESTORE_EMULATOR_HOST ? 'emulator' : 'cloud'}`);
}
main().catch((e) => { console.error('GAGAL: ' + (e.message || e)); process.exit(1); });
