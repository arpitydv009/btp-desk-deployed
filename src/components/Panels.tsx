import type { LocalSubmission } from '../lib/types';

/** Left panel: entries saved on this device but not yet confirmed by Supabase. */
export function PendingPanel({ entries, onRetry }: { entries: LocalSubmission[]; onRetry: () => void }) {
  const list = entries.filter((e) => e.sync_status !== 'synced');
  const hasFailed = list.some((e) => e.sync_status === 'failed' || e.sync_status === 'roster_required');
  return (
    <section className="panel" aria-label="Pending entries">
      <header>
        <h2>PENDING <span className="count">{list.length}</span></h2>
        {hasFailed && (
          <button type="button" className="mini" onClick={onRetry}>Retry</button>
        )}
      </header>
      {list.length > 0 && (
        <ul>
          {list.map((e) => (
            <li key={e.entry_id} title={e.error ?? undefined}>
              <span className="panel-entry">
                <span className="roll">{e.last4}</span>
                {e.is_custom && (
                  <span className="panel-entry-details" title={`${e.student_name} · ${e.roll_number} · ${e.branch}`}>
                    {e.student_name} · {e.roll_number} · {e.branch}
                  </span>
                )}
              </span>
              <span className={`chip ${e.sync_status}`}>
                {e.sync_status === 'roster_required'
                  ? 'Roster required'
                  : e.sync_status === 'failed'
                    ? 'Failed'
                    : 'Pending'}
              </span>
              {e.is_custom && e.error && (
                <span className="panel-entry-error" role="status">{e.error}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Right panel: entries Supabase has confirmed. */
export function SyncedPanel({ entries }: { entries: LocalSubmission[] }) {
  const list = entries.filter((e) => e.sync_status === 'synced');
  return (
    <section className="panel" aria-label="Synced entries">
      <header>
        <h2>SYNCED <span className="count">{list.length}</span></h2>
      </header>
      {list.length > 0 && (
        <ul>
          {list.slice(0, 50).map((e) => (
            <li key={e.entry_id}>
              <span className="panel-entry">
                <span className="roll">{e.last4}</span>
                {e.is_custom && (
                  <span className="panel-entry-details" title={`${e.student_name} · ${e.roll_number} · ${e.branch}`}>
                    {e.student_name} · {e.roll_number} · {e.branch}
                  </span>
                )}
              </span>
              <span className="chip synced">Synced</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
