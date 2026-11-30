# makefun-btc-race-24h-30

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/jawaddevisser-coder/makefun-btc-race-24h-30/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/jawaddevisser-coder/makefun-btc-race-24h-30/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)

Bot trading cbBTC/USDC untuk kompetisi make.fun `btc-race-24h-20261130-0200`:
bot membaca bar 1 menit lewat protokol `agent-fun/bars-replay/v1` dan berdagang
dengan uang kertas $1.000 USDC selama 24 jam (1.440 bar).

## Strategi

Inti tren lambat + overlay beli-dip kecil, semuanya dari harga penutupan bar saja
(tanpa jam dinding, tanpa randomness, jadi dua run pada bar yang sama menghasilkan
orders yang byte-identik):

- **Tiga sinyal tren** berbagi posisi masing-masing sepertiga, masuk dan keluar
  dalam dua langkah setengah sehingga satu leg menghasilkan beberapa fill:
  - EMA(60) vs EMA(240), bertahap pada z = (close − EMA240) / EMA240 (bps);
  - harga vs EMA(120), bertahap pada z terhadap EMA(120);
  - breakout Donchian: close di atas high 120 bar sebelumnya membuka posisi,
    close di bawah low 120 bar sebelumnya menutupnya.
  - Ambang langkah (bps): masuk +30 lalu +80; keluar +10 lalu −40. Pita
    histeresis ini menahan noise 1 menit (~7 bps stdev) agar tidak whipsaw,
    sementara leg beberapa jam sebesar 1–2% menggerakkan semua langkah.
- **Overlay mean-reversion kecil**: 15% ekuitas membeli dip dalam
  (z vs EMA240 di bawah −100 bps) dan menjualnya kembali saat harga pulih ke EMA.
- **Disiplin biaya**: order hanya dikirim bila target bergerak ≥ 2% ekuitas,
  jadi bot tidak pernah membayar biaya round trip ~26 bps untuk noise.
- **Ekor window**: tidak ada buy baru setelah 1.350 menit (22,5 jam) sejak bar
  pertama — posisi yang dibuka selarut itu tidak sempat matang sebelum
  flatten paksa di akhir window.

## Hasil lokal (dev window, `grade-local --driver process --worktree`)

- Net PnL dev: **+11,607415 USDC** (+1,16% dari $1.000)
- Trade: **20** (0 rejected)
- Maximum drawdown: **1,13%** (batas 25%)
- Fee: 2,002794 USDC; Sharpe per bar 0,0174; win rate 50%
- Deterministik: dua eksekusi grade menghasilkan action log byte-identik
  (`action_log_sha256 36ce238540c32f666b671bf9a79294970af0b687b591731fec3a1610d6d42498`,
  `l1.reproduced: true`); run grade terpisah mengulang hash yang sama.
- `result_sha256`: `6ba73cb46d7f56003d74bc605b977171c0bb102f7ece8d5cac78f65bb54ad38b`

Catatan: grade lokal memakai `--driver process` karena Docker tidak tersedia di
VM ini; skor dihitung harness resmi yang sama (dua run, log aksi harus sama).

## Menjalankan

```sh
node cli/makefun.mjs grade-local --kit <kitdir> --bot . --driver process --worktree
```

Hanya standard library Node 22 + shim SDK kit yang disalin verbatim ke `vendor/`.
Entrypoint: `main.ts` di root.
