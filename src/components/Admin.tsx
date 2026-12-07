import { useCallback, useEffect, useMemo, useState } from 'react';
import { supabase } from '../lib/supabase';

interface DeviceRow {
  device_id: string;
  user_id: string | null;
  label: string | null;
  pending_count: number;
  failed_count: number;
  last_sync_at: string | null;
  last_seen_at: string;
}

interface AdminEntry {
  entry_id: string;
  photo_ids_raw: string;
  branch: string | null;
  kind: string;
  status: string;
  created_at: string;
  device_id: string;
  user_id: string;
  photographers: { photographer_name: string } | null;
  profiles: { display_name: string } | null;
}

interface Totals {
  students: number;
  entries: number;
  active: number;
}

const ONLINE_WINDOW_MS = 2 * 60 * 1000;
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'medium' }) : '–');

export default function Admin() {
  const [totals, setTotals] = useState<Totals | null>(null);
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [entries, setEntries] = useState<AdminEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [operator, setOperator] = useState('');
  const [device, setDevice] = useState('');
  const [photographer, setPhotographer] = useState('');

  const load = useCallback(async () => {
    const [students, all, active, dev, ent] = await Promise.all([
      supabase.from('students').select('*', { count: 'exact', head: true }),
      supabase.from('entries').select('*', { count: 'exact', head: true }),
      supabase.from('entries').select('*', { count: 'exact', head: true }).eq('status', 'active'),
      supabase.from('devices').select('*').order('last_seen_at', { ascending: false }),
      supabase
        .from('entries')
        .select(
        )
        .order('created_at', { ascending: false })
        .limit(300),
    ]);
    const firstError = [students, all, active, dev, ent].find((r) => r.error)?.error;
    setError(firstError ? firstError.message : null);
    setTotals({ students: students.count ?? 0, entries: all.count ?? 0, active: active.count ?? 0 });
    setDevices((dev.data ?? []) as unknown as DeviceRow[]);
    setEntries((ent.data ?? []) as unknown as AdminEntry[]);
  }, []);

  useEffect(() => {
    void load();
    const id = window.setInterval(() => void load(), 10_000);
    return () => window.clearInterval(id);
  }, [load]);

  const deviceLabel = useMemo(() => new Map(devices.map((d) => [d.device_id, d.label ?? d.device_id.slice(0, 4)])), [devices]);
  const operatorNames = useMemo(() => [...new Set(entries.map((e) => e.profiles?.display_name ?? '').filter(Boolean))].sort(), [entries]);
  const photographerNames = useMemo(() => [...new Set(entries.map((e) => e.photographers?.photographer_name ?? '').filter(Boolean))].sort(), [entries]);

  const visible = entries.filter(
    (e) =>
      (!operator || e.profiles?.display_name === operator) &&
      (!device || e.device_id === device) &&
      (!photographer || e.photographers?.photographer_name === photographer),
  );

  const pending = devices.reduce((n, d) => n + d.pending_count, 0);
  const failed = devices.reduce((n, d) => n + d.failed_count, 0);
  const now = Date.now();
  const isOnline = (d: DeviceRow) => now - new Date(d.last_seen_at).getTime() < ONLINE_WINDOW_MS;
  const desksOnline = devices.filter(isOnline).length;

  return (
    <div className="admin">
      <header className="admin-head">
        <div className="brand">
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <path d="M7 0 14 7 7 14 0 7Z" fill="currentColor" />
          </svg>
          <span>BTP ADMIN</span>
        </div>
        <a href="#/">← Entry screen</a>
      </header>

      {error && <div className="notice" role="alert">{error}</div>}

      <section aria-label="Overview">
        <div className="cards">
          <Card label="Students" value={totals?.students} />
          <Card label="Entries synced" value={totals?.entries} />
          <Card label="Active entries" value={totals?.active} />
          <Card label="Pending on desks" value={pending} />
          <Card label="Failed on desks" value={failed} warn={failed > 0} />
          <Card label="Desks online" value={desksOnline} />
        </div>
      </section>

      <section aria-label="Desks">
        <h2 className="admin-h">Desks and synchronisation</h2>
        <p className="admin-note">Pending and failed counts are reported by each desk. The entries themselves appear below once they sync.</p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr><th>Desk</th><th>Status</th><th>Pending</th><th>Failed</th><th>Last sync</th><th>Last seen</th></tr>
            </thead>
            <tbody>
              {devices.length === 0 && <tr><td colSpan={6}>No desks have connected yet.</td></tr>}
              {devices.map((d) => (
                <tr key={d.device_id}>
                  <td>{d.label ?? d.device_id.slice(0, 4)}</td>
                  <td>{isOnline(d) ? 'Online' : 'Offline'}</td>
                  <td>{d.pending_count}</td>
                  <td className={d.failed_count > 0 ? 'warn' : ''}>{d.failed_count}</td>
                  <td>{fmt(d.last_sync_at)}</td>
                  <td>{fmt(d.last_seen_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section aria-label="Entries">
        <h2 className="admin-h">Entries</h2>
        <div className="filters">
          <label>Operator
            <select value={operator} onChange={(e) => setOperator(e.target.value)}>
              <option value="">All</option>
              {operatorNames.map((n) => <option key={n}>{n}</option>)}
            </select>
          </label>
          <label>Desk
            <select value={device} onChange={(e) => setDevice(e.target.value)}>
              <option value="">All</option>
              {devices.map((d) => <option key={d.device_id} value={d.device_id}>{d.label ?? d.device_id.slice(0, 4)}</option>)}
            </select>
          </label>
          <label>Photographer
            <select value={photographer} onChange={(e) => setPhotographer(e.target.value)}>
              <option value="">All</option>
              {photographerNames.map((n) => <option key={n}>{n}</option>)}
            </select>
          </label>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr><th>Time</th><th>Student</th><th>Branch</th><th>Photo IDs</th><th>Photographer</th><th>Operator</th><th>Desk</th><th>Type</th><th>Sync</th></tr>
            </thead>
            <tbody>
              {visible.length === 0 && <tr><td colSpan={9}>No entries.</td></tr>}
              {visible.map((e) => (
                <tr key={e.entry_id} className={e.status === 'superseded' ? 'dim' : ''}>
                  <td>{fmt(e.created_at)}</td>
                  <td>{e.branch ?? '–'}</td>
                  <td className="mono">{e.photo_ids_raw}</td>
                  <td>{e.photographers?.photographer_name ?? '–'}</td>
                  <td>{e.profiles?.display_name ?? '–'}</td>
                  <td>{deviceLabel.get(e.device_id) ?? '–'}</td>
                  <td>{e.kind === 'retake' ? 'Retake' : 'Entry'}{e.status === 'superseded' ? ' (superseded)' : ''}</td>
                  <td>Synced</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="admin-note">Showing the latest 300 entries. Superseded rows are older entries replaced by a retake; they are kept, not deleted.</p>
      </section>
    </div>
  );
}

function Card({ label, value, warn }: { label: string; value: number | undefined; warn?: boolean }) {
  return (
    <div className={`card ${warn ? 'warn' : ''}`}>
      <span className="card-value">{value ?? '…'}</span>
      <span className="card-label">{label}</span>
    </div>
  );
}
