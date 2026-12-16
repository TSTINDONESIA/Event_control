// Alur: admin buat event -> gudang siapkan (scan) + "Sudah disiapkan" + PDF kirim
// -> teknisi hanya melihat daftar -> gudang menerima barang kembali (scan QR atau centang) -> stok -> event selesai
import { ref, push, set, update, runTransaction, get, query, orderByChild, equalTo } from 'firebase/database';
import { db } from './firebase.js';
import { audit } from './util.js';
import { norm } from './pages/status.js';
import { notifRole, notifTeknisi } from './notify.js';

async function catat(a, tipe, profile, extra = {}) {
  const rec = { tipe, assetId: a.id, kode: a.kode, petugas: profile.uid, petugasNama: profile.nama, waktu: Date.now(), ...extra };
  for (let i = 0; i < 3; i++) {
    try { await push(ref(db, 'transactions'), rec); return; } catch { await new Promise((r) => setTimeout(r, 600)); }
  }
  throw new Error('Gagal mencatat transaksi. Coba lagi.');
}

// ubah status satu unit secara atomik; gagal bila status asal tidak cocok
async function ubah(a, dari, ke, eventId) {
  const r = await runTransaction(ref(db, 'assets/' + a.id), (cur) => {
    if (cur === null) return cur;
    if (!dari.includes(norm(cur.status))) return;
    const n = { ...cur, status: ke };
    if (eventId) n.eventId = eventId; else delete n.eventId;
    return n;
  });
  if (!r.committed) throw new Error(`${a.kode}: status unit sudah berubah (sekarang bukan ${dari.join('/')}).`);
}

// 1) Gudang scan: unit tersedia -> siap kirim untuk event ini
export async function siapkan(a, ev, profile) {
  if (norm(a.status) !== 'tersedia') {
    throw new Error(`${a.kode} tidak bisa disiapkan: status “${norm(a.status)}”${a.eventId && a.eventId !== ev.id ? ' (dipakai event lain)' : ''}.`);
  }
  await ubah(a, ['tersedia'], 'disiapkan', ev.id);
  await catat(a, 'siapkan', profile, { eventId: ev.id });
}

// salah scan: kembalikan ke tersedia
export async function batalSiapkan(a, ev, profile) {
  await ubah(a, ['disiapkan'], 'tersedia', null);
  await catat(a, 'batal', profile, { eventId: ev.id });
}

// 2) Kirim ke teknisi: semua unit siap kirim -> keluar. Tercatat sebagai laporan untuk admin.
export async function kirim(units, ev, profile, items = {}) {
  const ok = []; const gagal = [];
  for (const u of units) {
    try { await ubah(u, ['disiapkan'], 'keluar', ev.id); await catat(u, 'keluar', profile, { eventId: ev.id }); ok.push(u); }
    catch (e) { gagal.push(e.message); }
  }
  if (ok.length) {
    await set(push(ref(db, `serahTerima/${ev.id}`)), {
      tipe: 'keluar', uid: profile.uid, nama: profile.nama, waktu: Date.now(), jumlah: ok.length,
      teknisi: ev.teknisi || {},
      ...(Object.keys(items).length ? { items } : {}),
      units: Object.fromEntries(ok.map((u) => [u.id, { kode: u.kode, nama: u.nama || '', kategori: u.kategori || '' }])),
    });
    await update(ref(db, 'events/' + ev.id), { tahap: 'dikirim', dikirimWaktu: Date.now(), dikirimOleh: profile.nama });
    audit(profile.uid, 'kirim_teknisi', `${ev.nama}: ${ok.length} unit`).catch(() => {});
    notifTeknisi(profile, ev, 'Alat dikirim: ' + ev.nama, `${ok.length} unit alat dikirim gudang. Lihat daftarnya di aplikasi.`);
    notifRole(profile, 'admin', 'Alat dikirim: ' + ev.nama, `${profile.nama} mengirim ${ok.length} unit ke teknisi.`, ev.id);
  }
  return { ok, gagal };
}

// 3) Gudang menerima alat kembali (scan QR atau checklist): baik -> tersedia, rusak -> servis (masuk laporan kerusakan)
export async function terimaKembali(a, ev, profile, { rusak = false, catatan = '' } = {}) {
  await ubah(a, ['keluar'], rusak ? 'servis' : 'tersedia', null);
  await catat(a, rusak ? 'rusak' : 'masuk', profile, { eventId: ev.id, kondisi: rusak ? 'rusak' : 'baik', ...(catatan.trim() ? { catatan: catatan.trim() } : {}) });
  if (rusak) {
    await buatTiket(a, profile, { eventId: ev.id, keluhan: catatan.trim() || `Rusak saat kembali dari ${ev.nama}` });
    notifRole(profile, 'admin', 'Alat rusak: ' + a.kode, `${a.nama || a.kode} rusak saat kembali dari ${ev.nama}. ${catatan.trim()}`, ev.id);
    try { await set(push(ref(db, 'laporanRusak')), { assetId: a.id, kode: a.kode, eventId: ev.id, uid: profile.uid, nama: profile.nama, catatan: catatan.trim() || 'Rusak saat dikembalikan', waktu: Date.now() }); } catch { /* opsional */ }
  }
}

// setelah semua unit kembali, event ditandai selesai
export async function selesaikanEvent(ev, profile) {
  await update(ref(db, 'events/' + ev.id), { tahap: 'selesai', selesaiWaktu: Date.now() });
  audit(profile.uid, 'event_selesai', ev.nama).catch(() => {});
  notifRole(profile, 'admin', 'Event selesai: ' + ev.nama, 'Semua alat sudah kembali ke gudang.', ev.id);
  notifTeknisi(profile, ev, 'Event selesai: ' + ev.nama, 'Semua alat sudah diterima kembali gudang. Terima kasih.');
}

// admin/gudang: tindakan manual di halaman unit
export async function tandai(a, ke, profile, catatan) {
  const tipe = { servis: 'rusak', hilang: 'hilang', tersedia: 'pulih' }[ke];
  await ubah(a, ['tersedia', 'disiapkan', 'keluar', 'servis', 'hilang'], ke, null);
  await catat(a, tipe, profile, catatan ? { catatan } : {});
  if (ke === 'servis') await buatTiket(a, profile, { keluhan: catatan || 'Ditandai rusak manual' });
  else await tutupTiket(a, profile, ke === 'tersedia' ? 'selesai' : 'dibatalkan', `Unit ditandai ${ke} manual oleh ${profile.nama}`);
  const lbl = { servis: 'rusak / servis', hilang: 'hilang', tersedia: 'tersedia lagi' }[ke];
  notifRole(profile, profile.role === 'admin' ? 'warehouse' : 'admin', 'Status alat: ' + a.kode, `${a.nama || a.kode} ditandai ${lbl} oleh ${profile.nama}.${catatan ? ' ' + catatan : ''}`);
}

// ---- tahap event ----

// Gudang: tutup tahap penyiapan (tombol "Sudah disiapkan")
export async function selesaiSiapkan(ev, profile) {
  await update(ref(db), {
    [`events/${ev.id}/tahap`]: 'siap',
    [`events/${ev.id}/siapWaktu`]: Date.now(),
    [`events/${ev.id}/siapOleh`]: profile.nama,
  });
  audit(profile.uid, 'event_disiapkan', ev.nama).catch(() => {});
  notifRole(profile, 'admin', 'Alat siap: ' + ev.nama, `${profile.nama} selesai menyiapkan alat.`, ev.id);
  notifTeknisi(profile, ev, 'Alat disiapkan: ' + ev.nama, 'Gudang sudah menyiapkan alat Anda, tinggal dikirim.');
}

// Gudang: buka lagi penyiapan (mis. ada alat yang kelupaan) selama belum dikirim
export async function bukaPenyiapan(ev, profile) {
  await update(ref(db), {
    [`events/${ev.id}/tahap`]: 'rencana',
    [`events/${ev.id}/siapWaktu`]: null,
    [`events/${ev.id}/siapOleh`]: null,
    [`events/${ev.id}/siapGudang`]: null,
  });
  audit(profile.uid, 'event_buka_siap', ev.nama).catch(() => {});
}

// Tutup penyiapan satu gudang (g = 1 atau 2). Gudang 2 = serah ke Gudang 1.
// final = gudang lain sudah menutup -> event masuk tahap "siap".
export async function tutupGudang(ev, g, jumlah, final, profile) {
  const up = { [`events/${ev.id}/siapGudang/g${g}`]: { waktu: Date.now(), oleh: profile.nama, jumlah } };
  if (final) {
    up[`events/${ev.id}/tahap`] = 'siap';
    up[`events/${ev.id}/siapWaktu`] = Date.now();
    up[`events/${ev.id}/siapOleh`] = profile.nama;
  }
  await update(ref(db), up);
  audit(profile.uid, 'gudang_tutup', `${ev.nama}: Gudang ${g}, ${jumlah} unit`).catch(() => {});
  notifRole(profile, 'admin', `Gudang ${g} selesai: ${ev.nama}`, `${profile.nama} menyiapkan ${jumlah} unit.${final ? ' Semua gudang selesai, alat siap kirim.' : ''}`, ev.id);
  if (final) notifTeknisi(profile, ev, 'Alat disiapkan: ' + ev.nama, 'Gudang sudah menyiapkan alat Anda, tinggal dikirim.');
}

// Buka lagi penyiapan satu gudang (selama belum dikirim)
export async function bukaGudang(ev, g, profile) {
  await update(ref(db), {
    [`events/${ev.id}/siapGudang/g${g}`]: null,
    [`events/${ev.id}/tahap`]: 'rencana',
    [`events/${ev.id}/siapWaktu`]: null,
    [`events/${ev.id}/siapOleh`]: null,
  });
  audit(profile.uid, 'gudang_buka', `${ev.nama}: Gudang ${g}`).catch(() => {});
}

// Teknisi: laporkan alat rusak / perlu dicek -> masuk laporan kerusakan + notifikasi ke gudang dan admin
export async function laporAlat(a, ev, profile, jenis, catatan) {
  const txt = String(catatan || '').trim();
  await set(push(ref(db, 'laporanRusak')), { assetId: a.id, kode: a.kode, eventId: ev.id, uid: profile.uid, nama: profile.nama, jenis, catatan: txt, waktu: Date.now() });
  audit(profile.uid, 'lapor_alat', `${a.kode} (${jenis}) ${ev.nama}`).catch(() => {});
  const judul = `${jenis === 'rusak' ? 'Alat rusak' : 'Alat perlu dicek'}: ${a.kode}`;
  const pesan = `${profile.nama} (${ev.nama}): ${a.nama || a.kode}. ${txt}`;
  await Promise.all([notifRole(profile, 'warehouse', judul, pesan, ev.id), notifRole(profile, 'admin', judul, pesan, ev.id)]);
}

// ---- perbaikan (maintenance) ----
// Alur tiket: menunggu -> dikerjakan -> selesai (unit tersedia lagi) / tidak_bisa (admin memutuskan)

const TERBUKA = ['menunggu', 'dikerjakan'];
const tiketAset = async (assetId) => Object.entries((await get(query(ref(db, 'perbaikan'), orderByChild('assetId'), equalTo(assetId)))).val() || {});

// otomatis dipanggil saat unit menjadi servis/rusak. Satu unit hanya punya satu tiket terbuka.
export async function buatTiket(a, profile, { keluhan = '', eventId = null } = {}) {
  try {
    if ((await tiketAset(a.id)).some(([, t]) => TERBUKA.includes(t.status))) return;
    await set(push(ref(db, 'perbaikan')), {
      assetId: a.id, kode: a.kode, nama: a.nama || '', kategori: a.kategori || '',
      keluhan: String(keluhan).slice(0, 1000), status: 'menunggu', waktu: Date.now(),
      dibuatOleh: profile.uid, dibuatOlehNama: profile.nama, ...(eventId ? { eventId } : {}),
    });
    notifRole(profile, 'maintenance', 'Perbaikan baru: ' + a.kode, `${a.nama || a.kode}: ${keluhan || 'rusak'}`);
  } catch { /* tiket tidak boleh menggagalkan aksi utama */ }
}

// unit sudah ditandai tersedia/hilang manual: tutup tiket yang masih terbuka
export async function tutupTiket(a, profile, status, catatan) {
  try {
    for (const [id, t] of await tiketAset(a.id)) {
      if (TERBUKA.includes(t.status)) await update(ref(db, 'perbaikan/' + id), { status, selesaiWaktu: Date.now(), catatanKerja: catatan });
    }
  } catch { /* opsional */ }
}

// maintenance mengambil tiket (hanya satu orang yang bisa mengambil)
export async function mulaiPerbaikan(t, profile) {
  const r = await runTransaction(ref(db, 'perbaikan/' + t.id), (cur) => {
    if (cur === null) return cur;
    if (cur.status !== 'menunggu') return;
    return { ...cur, status: 'dikerjakan', teknisiUid: profile.uid, teknisiNama: profile.nama, mulaiWaktu: Date.now() };
  });
  if (!r.committed) throw new Error(`${t.kode}: tiket sudah diambil orang lain atau sudah berubah.`);
  await catat({ id: t.assetId, kode: t.kode }, 'perbaikan_mulai', profile, t.eventId ? { eventId: t.eventId } : {});
  audit(profile.uid, 'perbaikan_mulai', t.kode).catch(() => {});
  notifRole(profile, 'warehouse', 'Mulai diperbaiki: ' + t.kode, `${profile.nama} mengerjakan ${t.nama || t.kode}.`);
}

// maintenance menyelesaikan: berhasil -> unit tersedia lagi; tidak bisa -> tetap servis, admin diberi tahu
export async function selesaiPerbaikan(t, profile, { berhasil, catatan = '', biaya = '' }) {
  const txt = String(catatan).trim();
  if (!txt) throw new Error('Isi catatan tindakan (apa yang dikerjakan).');
  const a = { id: t.assetId, kode: t.kode };
  if (berhasil) {
    await ubah(a, ['servis'], 'tersedia', null);
    await catat(a, 'perbaikan_selesai', profile, { catatan: txt });
  }
  const n = Number(String(biaya).replace(/\D/g, ''));
  await update(ref(db, 'perbaikan/' + t.id), {
    status: berhasil ? 'selesai' : 'tidak_bisa', selesaiWaktu: Date.now(), catatanKerja: txt.slice(0, 1000),
    ...(n > 0 ? { biaya: n } : {}),
  });
  audit(profile.uid, berhasil ? 'perbaikan_selesai' : 'perbaikan_gagal', `${t.kode}: ${txt}`).catch(() => {});
  const judul = berhasil ? 'Selesai diperbaiki: ' + t.kode : 'Tidak bisa diperbaiki: ' + t.kode;
  const pesan = `${profile.nama}: ${txt}${berhasil ? ' Unit sudah tersedia lagi.' : ' Mohon admin memutuskan (pensiunkan / ganti).'}`;
  await Promise.all([notifRole(profile, 'admin', judul, pesan), notifRole(profile, 'warehouse', judul, pesan)]);
}

// admin: unit yang tidak bisa diperbaiki dipensiunkan
export async function pensiunkanUnit(t, profile) {
  const a = { id: t.assetId, kode: t.kode };
  await ubah(a, ['servis'], 'pensiun', null);
  await catat(a, 'pensiun', profile, { catatan: 'Tidak bisa diperbaiki' });
  await update(ref(db, 'perbaikan/' + t.id), { pensiun: true });
  audit(profile.uid, 'pensiun_unit', t.kode).catch(() => {});
}
