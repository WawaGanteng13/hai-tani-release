# Arsitektur Hai Tani (F3)

Peta hasil pemecahan monolit `server.ts` (11.538 → 10.874 baris, 77 route,
207 fungsi, 18 store global). Aturan: modul `lib/` tanpa state global kecuali
dinyatakan; route per domain menerima dependensi eksplisit.

## Store global (tetap di server.ts hingga F3-db)

`adminsDb affiliateDb cashDb commoditiesDb documentsDb eventsDb farmersDb
feedbackDb fruitPricesDb hppDb komoditasDb needsDb notificationsDb offersDb
productsDb stockDb suppliersDb usersDb` + `sessions` (Map, cadangan Firestore).

## Modul lib/

- `util.ts` — 20 fungsi murni: telepon (`normalizePhone`, `toWaNumber`,
  `maskPhone`), koordinat (`isValidWaCoords`, `waLocationMapsUrl`,
  `isIndonesiaCoords`), parse Indonesia (`parseQtyKg`, `parseRpPerKg`,
  `parseRupiah`, `parseQtySatuan`, `parseKg`, `parseIdNumber`),
  format (`fmtRp`, `fmtKg`), validasi (`isValidIsoDate`, `isValidMusim`),
  bantu (`komMatch`, `matchNameInText`, `waMonth`, `cashSaldo`).
- `session.ts` — sesi dashboard lintas-instance (kunci, mint, baca, hidrasi).
- `store.ts` (F2) — dual-write Firestore. `sheets-sync.ts`, `sheet-row.ts`,
  `decision.ts`, `next-id.ts` — sudah ada sebelumnya.

## Domain route (77)

auth(4) admins(3) farmers(5) suppliers(4) cash(3) stock(3) commodities(2)
fruit-prices(4) farmer-needs(4) offers(2) hpp(2) notifications(4) chat/WA(12)
AI(8: laya/9router/meta/status/metrics/strategic/interventions) sheets(7)
misc(11: health/kartu/publik/harga-pasar/aktivitas/agronomy/analytics/maps/trace)

Target F3: `lib/routes/<domain>.ts` per domain; `server.ts` tinggal wiring.
Selesai: `auth.ts` (4 route), `farmers.ts` (5 route), `suppliers.ts` (4 route),
`erp.ts` (8 route kas/stok/HPP), `offers.ts` (2 route), `notifications.ts` (4 route).
