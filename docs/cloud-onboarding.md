# Onboarding Hai Tani ke Google Cloud (Cloud Run)

Target: backend Hai Tani jalan 24/7 di Cloud Run region Jakarta, data JSON tetap
persisten di bucket GCS. Kredit trial $300/90 hari menutup masa ukur.

```
Meta WA ---> forwarder Vercel ---> Cloud Run (haitani-backend, :8080) <-- dashboard Vercel
                                      |  DATA_DIR=/mnt/data (GCS Fuse)
                                      v
                               bucket GCS (farmers/admins/kas/stok/latihan/media)
```

## Keputusan kunci

- Storage v1 = bucket GCS via volume Cloud Run (tanpa ubah kode baca/tulis).
  Migrasi Firestore ditunda (opsi, bukan syarat).
- Region `asia-southeast2` (Jakarta): dekat pengguna WA.
- `min-instances=1` selama kredit (webhook selalu hangat); tuas hemat =
  turunkan ke 0 bila tagihan idle berlebih (kode tahan cold-start via ack).
- LLM tetap kunci AI Studio (bukan Vertex) = nol biaya GCP untuk AI.
- Prod lokal (PC, task HaiTaniBackend) JANGAN dimatikan sebelum cloud stabil H+3.

## 0. Prasyarat

- Project GCP + billing aktif (trial). Ganti `<PROJECT>` dan `<BUCKET>`
  (nama bucket unik global, mis. `haitani-prod-data`).
- Enable API (sekali, via Console atau CLI):

```bash
gcloud services enable run.googleapis.com cloudbuild.googleapis.com \
  artifactregistry.googleapis.com secretmanager.googleapis.com storage.googleapis.com \
  --project=<PROJECT>
```

## 1. Bucket data + seed awal

```bash
# Bucket regional Jakarta + versioning (pengaman tulis rusak)
gcloud storage buckets create gs://<BUCKET> --location=asia-southeast2 \
  --uniform-bucket-level-access --project=<PROJECT>
# Catatan: `buckets update --versioning` hang di gcloud 537/Windows —
# pakai REST (token tak ditampilkan) atau toggle di Console:
# $tok = gcloud auth print-access-token
# Invoke-RestMethod -Method Patch -Uri "https://storage.googleapis.com/storage/v1/b/<BUCKET>?project=<PROJECT>" `
#   -Headers @{'Authorization' = "Bearer $tok"} -ContentType 'application/json' `
#   -Body '{"versioning":{"enabled":true}}'
gcloud storage buckets update gs://<BUCKET> --versioning

# Seed dari prod lokal (PC): HANYA file *_db.json (allowlist).
# JANGAN pakai *.json mentah: pernah menyeret gcp-service-account.json
# (kunci privat!) ke bucket. .session-key jangan ikut (sesi baru saja).
gcloud storage cp D:\PindahanDariC\Users\USER\Downloads\remix-taniai-extracted\data\*_db.json gs://<BUCKET>/ --project=<PROJECT>
```

Catatan: `admins_db.json` ikut tersalin agar password dashboard tetap sama.
Kredensial Sheets (bila dipakai) WAJIB via secret `GOOGLE_SERVICE_ACCOUNT_JSON`
(env), bukan file di bucket — lihat langkah 3 opsional.

## 2. Service account + IAM

Pakai service account khusus (bukan default) agar izin sempit:

```bash
gcloud iam service-accounts create haitani-run --display-name="Hai Tani Cloud Run" --project=<PROJECT>
SA=haitani-run@<PROJECT>.iam.gserviceaccount.com
gcloud storage buckets add-iam-policy-binding gs://<BUCKET> \
  --member=serviceAccount:$SA --role=roles/storage.objectAdmin
```

(Akses secret diberikan per-secret di langkah 3.)

## 3. Secret (Secret Manager)

Minimal 6 (nilai = isi .env prod; JANGAN commit):

```bash
for s in haitani-gemini-key haitani-wa-token haitani-wa-appsecret haitani-forward-secret haitani-monitor-secret haitani-session-key; do
  gcloud secrets create $s --replication-policy=automatic --project=<PROJECT>
done
# Isi tiap secret (tempel nilai saat diminta, tanpa newline):
#   GEMINI_API_KEY         -> haitani-gemini-key
#   WHATSAPP_ACCESS_TOKEN  -> haitani-wa-token
#   WHATSAPP_APP_SECRET    -> haitani-wa-appsecret
#   FORWARD_SECRET         -> haitani-forward-secret
#   MONITOR_SECRET         -> haitani-monitor-secret (acak 32+ char)
#   SESSION_KEY_HEX        -> haitani-session-key (64 hex acak, kunci HMAC sesi;
#                             WAJIB sama di semua instance — generate sekali:
#                             node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))"
#                             lalu pipe ke `versions add --data-file=-`)
printf '%s' '<NILAI>' | gcloud secrets versions add haitani-gemini-key --data-file=- --project=<PROJECT>
# ... ulangi untuk 5 lainnya, lalu beri akses baca ke SA:
for s in haitani-gemini-key haitani-wa-token haitani-wa-appsecret haitani-forward-secret haitani-monitor-secret haitani-session-key; do
  gcloud secrets add-iam-policy-binding $s --member=serviceAccount:$SA \
    --role=roles/secretmanager.secretAccessor --project=<PROJECT>
done
```

Opsional (bila dipakai prod): `NINEROUTER_KEY`, `META_MODEL_KEY`,
`NVIDIA_NIM_KEY`, `APPS_SCRIPT_SECRET`, `GOOGLE_SERVICE_ACCOUNT_JSON` —
tambah secret + entri `--update-secrets` di `cloudbuild.yaml`.

## 4. Deploy

Jalur A — Console (tanpa install apa pun):

1. Cloud Run > Create Service > **Continuously deploy from a repository** >
   hubungkan repo GitHub `hai-tani-release` > Dockerfile (file `Dockerfile`).
2. Region `asia-southeast2`, CPU 1, memori 1Gi, min 1 / maks 1 instance
   saat cutover (naikkan ke 2 setelah langkah 9 terverifikasi).
3. Variables: `NODE_ENV=production`, `DATA_DIR=/mnt/data`,
   `INTENT_ENGINE=gemini`, `STORE_BACKEND=dual`, `FIRESTORE_DB=haitani`.
   Secrets: 6 secret langkah 3 (mount sbg env).
4. Volume: tambah GCS `gs://<BUCKET>` di `/mnt/data`, service account
   `haitani-run`. Allow unauthenticated. Create.

Jalur B — CLI (butuh [gcloud](https://cloud.google.com/sdk/docs/install)):

```bash
# Tambahkan SA ke cloudbuild.yaml (flag --service-account) atau set manual:
gcloud builds submit --config cloudbuild.yaml \
  --substitutions _REGION=asia-southeast2,_DATA_BUCKET=<BUCKET>,_MIN_INSTANCES=1 \
  --project=<PROJECT>
```

## 5. Set URL eksak (deploy #1 selesai)

Deploy pertama belum tahu URL publiknya; fallback host-request menutupinya.
Setelah URL `https://haitani-backend-xxx-uc.a.run.app` terbit:

```bash
# ^;^ = pemisah custom (WAJIB bila ada nilai mengandung koma, mis. CORS_ORIGINS).
gcloud run services update haitani-backend --region=asia-southeast2 \
  --update-env-vars='^;^APP_URL=<RUN-URL>;KARTU_PUBLIC_BASE=<RUN-URL>;CORS_ORIGINS=https://haitani.my.id,https://www.haitani.my.id' \
  --project=<PROJECT>
```

## 6. Wiring Vercel + Meta

- Vercel forwarder: env `BACKEND_URL=<RUN-URL>` > **Redeploy** (env baru
  butuh deploy ulang agar termuat).
- Dashboard Vercel: env `VITE_BACKEND_URL=<RUN-URL>` > **Redeploy**.
- Meta webhook: TETAP ke URL Vercel (tak berubah).
- Uji kirim pesan WA "halo" ke nomor bot.

## 7. Verifikasi

- [ ] `GET <RUN-URL>/api/health` → ok, farmers=15, admins=7.
- [ ] Login dashboard + `POST /api/laya/decide` → `source: gemini_decision`.
- [ ] Pesan WA 1-on-1 dibalas < 8 dtk (2 kali: hangat + dingin).
- [ ] Spreadsheet write-behind terisi (bila GOOGLE_* dikonfigurasi).
- [ ] Billing: budget alert 50/90/100% aktif.

## 8. Monitor kuota AI (Cloud Scheduler, sebagai kode)

Probe harian `GET /api/ai-status?alert=1` + alert WA ke super admin bila gagal:

```bash
# MONITOR_SECRET = nilai secret haitani-monitor-secret (baca sekali, jangan commit)
gcloud scheduler jobs create http haitani-ai-watch \
  --location=asia-southeast2 --schedule='0 0 * * *' --time-zone='Asia/Jakarta' \
  --uri='https://haitani-backend-b3tmozcflq-et.a.run.app/api/ai-status?alert=1' \
  --http-method=GET \
  --headers='x-tani-monitor-secret=<MONITOR_SECRET>' \
  --project=<PROJECT>
# Uji manual: gcloud scheduler jobs run haitani-ai-watch --location=asia-southeast2
```

## 9. Cutover multi-instance (pasca dual-write)

Urutan aman (jangan dibalik):

1. Impor snapshot bucket ke Firestore (DB masih kosong — aman menimpa):
   `$env:DATA_DIR='<TMP>'; gcloud storage cp gs://<BUCKET>/*_db.json $env:DATA_DIR/`
   lalu `node scripts/firestore-import.cjs` (ADC: `FIRESTORE_PROJECT=<PROJECT>`
   bila perlu; JANGAN set `FIRESTORE_EMULATOR_HOST`).
2. Deploy dual (`cloudbuild.yaml`: `STORE_BACKEND=dual`, secret ke-6,
   maks tetap 1). Dual-write best-effort menimpa impor dengan data terkini.
3. Verifikasi: `GET /api/health` ok; login dashboard + `/api/auth/me` 200;
   unduh ulang snapshot segar ke `<TMP2>` lalu
   `$env:DATA_DIR='<TMP2>'; node scripts/firestore-compare.cjs` → IDENTIK.
   Catatan: admin wajib login ulang sekali (sesi lama tak terbawa).
4. Bump: `gcloud run services update haitani-backend
   --region=asia-southeast2 --max-instances=2`; uji login + `/api/auth/me`
   berulang (trafik tersebar ke 2 instance — semua harus 200).
5. Rollback: bila gagal, alihkan traffic ke revisi lama (1 instance)
   — JSON tetap sumber kebenaran, Firestore boleh diabaikan.

## Biaya & guard

- Selalu-pantau: Billing > Budgets & alerts (satu budget project, alert
  50/90/100%). Label project `haitani` + `landscapein` terpisah agar
  pemakaian per project terbaca.
- Tuas bila idle mahal: `--min-instances=0` (gratis saat sepi; cold-start
  pertama ±detik, ditutup pola ack + jawaban susulan).
- Egress gratis cuma 1 GB/bln per billing account (dipakai bersama
  LandscapeIN bila kelak pindah Vertex).

## Rollback

- Data Firestore: PITR aktif (7 hari) + backup terjadwal harian retensi 7 hari
  + delete protection. Pulihkan: `gcloud firestore databases restore ...`
  (lihat `gcloud firestore databases restore --help`).
- Revisi gagal: Cloud Run > Revisions > alihkan traffic ke revisi lama.
- Darurat: prod lokal masih utuh — arahkan `BACKEND_URL`/`VITE_BACKEND_URL`
  kembali ke tunnel lokal + redeploy Vercel.

## Troubleshooting

- `403` di URL publik padahal deploy sukses: binding `allUsers` hilang —
  pulihkan: `gcloud run services add-iam-policy-binding haitani-backend
  --region=asia-southeast2 --member=allUsers --role=roles/run.invoker`.
- `403` tulis data: SA kurang `storage.objectAdmin` di bucket (langkah 2).
- Secret kosong: nama secret salah / versi belum `latest` / SA tanpa accessor.
- Boot lambat pertama: initPersistence + preload wajar ±30-60 dtk; health
  check Cloud Run beri timeout 300 dtk.
- 503 dingin acak: naikkan min-instances sementara ke 1 saat ukur.
- Rotasi secret: versi `:latest` hanya di-mount instance BARU; toggle
  min-instances 0→1 TIDAK menjamin daur instance — paksa revisi baru via
  `gcloud run deploy <svc> --image=<img-aktif> --region=...` (config ikut).

