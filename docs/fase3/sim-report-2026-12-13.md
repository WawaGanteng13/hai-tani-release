# Laporan simulasi chat + tes sistem — 13 Des 2026

Pelari: `node docs/fase3/sim-chat.js [baseUrl]` (butuh `FORWARD_SECRET`, server + `seed-ci-users.js`).
Server uji: `INTENT_ENGINE=gemini`, kunci Gemini live, `DISABLE_WA_OUTBOUND=true`, DATA_DIR segar.

## Hasil akhir (semua hijau)

| Suite | Hasil |
|---|---|
| sim-chat (28 kasus: sapa→foto nota→koreksi) | 28/28 |
| tier-gate | 4/4 |
| role-context-gate | 5/5 |
| router-shadow-gate | 18/18 |
| order-notify-gate | 10/10 |
| deal-fulfil-gate (judge mati + judge live) | 14/14 keduanya |
| stress (3000 baca + 20 chat) | 0 gagal |
| lint (tsc), decision self-check, build | bersih |

## Masalah ditemukan & diperbaiki

1. **`rekap` polos salah cabang (server.ts).** Gemini mengklasifikannya
   `catat_kas` 80% → bot menagih field transaksi yang tak pernah ditawarkan.
   Perbaikan: intersepsi ujaran ringkasan polos sebelum ERP — admin dapat
   laporan agregasi, petani dapat klarifikasi "Mau rekap apa?"; `rekap kas/stok`
   jadi perintah baca saldo. (`isAnalyticsQuery` + blok 0a0 + `erpReadCash/Stock`)
2. **Ekor diagnosa hama menempel di foto nota (server.ts).** Semua foto
   non-fulfilapat embel-embel "Gejalanya di daun tua atau pucuk?" + kasus `DG-xxx`.
   Perbaikan: lewati loop diagnosa bila analisis/caption menandakan dokumen
   (nota/struk/kwitansi/dokumen/dll). Jalur foto daun terverifikasi tetap jalan.
3. **Sim menelan balasan throttle (sim-chat.js).** Aser transpose kini menolak teks
   `Pelan-pelan`, jeda minimal 4 dtk, kasus teks-panjang pakai nomor sendiri.
4. **deal-fulfil-gate hanya valid saat juri mati.** Kontraknya
   (`DISABLE_VISION_JUDGE=true`) didokumentasikan; kini dukung mode juri-live
   via `JUDGE_ON=1` + fixture `fixtures/tomat.jpg` (stub 1px tetap untuk CI).
5. **Koreksi foto kehilangan konteks (temuan Wawa via screenshot).**
   "Bukan engkom tapi kangkung" dibajak cabang komoditas/ERP-stok.
   Perbaikan: `/api/wa-media` menyimpan analisis ke `user.lastPhoto`;
   `/api/chat` mencegat pola koreksi ("bukan X tapi Y", "maksudnya", ...)
   sebelum cabang lain — deterministik bila terurai (tanpa token),
   LLM dengan konteks foto bila tidak; draf terbuka & pendingAsk menang.
   5 kasus sim baru hijau (deterministik, berantai, LLM-fallback, draf-menang).

## Bukti mutu vision (live)

- Foto nota tulis: terbaca sempurna (Urea 2 sak, NPK 1 sak, pestisida 1 botol,
  total Rp640.000, 15/09/2024) — tanpa ekor diagnosa setelah perbaikan.
- Foto tomat lolos juri fulfil live; foto daun tetap masuk alur diagnosa (DG-001).

## Cara ulang

```powershell
$env:FORWARD_SECRET='...'; node docs/fase3/seed-ci-users.js  # DATA_DIR segar
node docs/fase3/sim-chat.js http://127.0.0.1:PORT
```
