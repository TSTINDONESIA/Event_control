import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../AuthContext.jsx';
import { useVal, list, fmt } from '../util.js';
import { mulaiPerbaikan, selesaiPerbaikan, pensiunkanUnit } from '../flow.js';
import { Loading } from '../components.jsx';
import { EmptyState } from '../ui.jsx';
import { PERBAIKAN } from './status.js';

const TABS = [['menunggu', 'Menunggu'], ['dikerjakan', 'Dikerjakan'], ['selesai', 'Selesai']];
const rp = (n) => 'Rp ' + Number(n).toLocaleString('id-ID');

function Tiket({ t, events, me, role, run, busy }) {
  const [f, setF] = useState({ catatan: '', biaya: '' });
  const bisaKerja = role === 'maintenance' || role === 'admin';
  const punyaSaya = t.teknisiUid === me || role === 'admin';
  const st = PERBAIKAN[t.status];
  return (
    <div className="card flag">
      <div className="row">
        <b><Link to={'/aset/' + t.assetId}>{t.kode}</Link> {t.nama}</b>
        <span className="sp" />
        <span className={'badge ' + st.cls}>{st.label}</span>
      </div>
      <p style={{ margin: '8px 0' }}>{t.keluhan}</p>
      <small>
        Dilaporkan {fmt(t.waktu)}{t.dibuatOlehNama ? ' oleh ' + t.dibuatOlehNama : ''}
        {t.eventId && events?.[t.eventId] ? ' · dari event ' + events[t.eventId].nama : ''}
        {t.teknisiNama ? ` · dikerjakan ${t.teknisiNama}` : ''}
        {t.selesaiWaktu ? ' · selesai ' + fmt(t.selesaiWaktu) : ''}
      </small>
      {t.catatanKerja && <p style={{ margin: '8px 0 0' }}><small><b>Tindakan:</b> {t.catatanKerja}{t.biaya ? ' · biaya ' + rp(t.biaya) : ''}</small></p>}

      {t.status === 'menunggu' && bisaKerja && <Mulai t={t} run={run} busy={busy} />}

      {t.status === 'dikerjakan' && bisaKerja && punyaSaya && (
        <form className="row" style={{ marginTop: 10 }} onSubmit={(e) => e.preventDefault()}>
          <input aria-label="Catatan tindakan" style={{ flex: 1, minWidth: 200 }} placeholder="Apa yang dikerjakan / diganti? (wajib)" value={f.catatan} onChange={(e) => setF({ ...f, catatan: e.target.value })} />
          <input aria-label="Biaya" inputMode="numeric" style={{ width: 140 }} placeholder="Biaya (opsional)" value={f.biaya} onChange={(e) => setF({ ...f, biaya: e.target.value })} />
          <Selesai t={t} f={f} run={run} busy={busy} />
        </form>
      )}

      {t.status === 'tidak_bisa' && role === 'admin' && !t.pensiun && (
        <p><Pensiun t={t} run={run} busy={busy} /></p>
      )}
      {t.status === 'tidak_bisa' && t.pensiun && <p><small>Unit sudah dipensiunkan.</small></p>}
    </div>
  );
}

// tombol-tombol memakai profil asli dari useAuth supaya nama petugas tercatat benar
function Mulai({ t, run, busy }) {
  const { profile } = useAuth();
  return <p><button disabled={busy} onClick={() => run(() => mulaiPerbaikan(t, profile), 'Tiket diambil. Selamat bekerja.')}>Ambil &amp; mulai kerjakan</button></p>;
}
function Selesai({ t, f, run, busy }) {
  const { profile } = useAuth();
  const go = (berhasil) => {
    if (!confirm(berhasil ? `Unit ${t.kode} sudah selesai diperbaiki dan siap dipakai lagi?` : `Unit ${t.kode} tidak bisa diperbaiki?`)) return;
    run(() => selesaiPerbaikan(t, profile, { berhasil, ...f }), berhasil ? 'Selesai. Unit tersedia lagi di gudang.' : 'Dilaporkan ke admin.');
  };
  return (
    <>
      <button disabled={busy} onClick={() => go(true)}>Selesai diperbaiki</button>
      <button className="danger" disabled={busy} onClick={() => go(false)}>Tidak bisa diperbaiki</button>
    </>
  );
}
function Pensiun({ t, run, busy }) {
  const { profile } = useAuth();
  return <button className="danger" disabled={busy} onClick={() => confirm(`Pensiunkan ${t.kode}? Unit tidak akan dipakai lagi.`) && run(() => pensiunkanUnit(t, profile), 'Unit dipensiunkan.')}>Pensiunkan unit</button>;
}

export default function Perbaikan() {
  const { profile } = useAuth();
  const tk = useVal('perbaikan');
  const events = useVal('events');
  const [tab, setTab] = useState('menunggu');
  const [msg, setMsg] = useState('');
  const [ok, setOk] = useState('');
  const [busy, setBusy] = useState(false);
  if (tk === undefined) return <Loading />;
  const rows = list(tk).sort((x, y) => (y.waktu || 0) - (x.waktu || 0));
  const shown = rows.filter((x) => (tab === 'selesai' ? ['selesai', 'tidak_bisa', 'dibatalkan'].includes(x.status) : x.status === tab));
  const n = (s) => rows.filter((x) => (s === 'selesai' ? ['selesai', 'tidak_bisa', 'dibatalkan'].includes(x.status) : x.status === s)).length;
  async function run(fn, okText) {
    setBusy(true); setMsg(''); setOk('');
    try { await fn(); setOk(okText); } catch (e) { setMsg(e.message); }
    setBusy(false);
  }
  return (
    <>
      <div className="row" role="tablist">
        {TABS.map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? '' : 'ghost'} onClick={() => setTab(k)}>{l} ({n(k)})</button>)}
      </div>
      {msg && <p className="err" role="alert">{msg}</p>}
      {ok && <p className="okmsg" role="status">{ok}</p>}
      {shown.length === 0 ? <EmptyState icon="tools">Tidak ada tiket di tab ini.</EmptyState>
        : shown.map((t) => <Tiket key={t.id} t={t} events={events} me={profile.uid} role={profile.role} run={run} busy={busy} />)}
    </>
  );
}
