import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeEvent, KeyboardEvent } from 'react';
import * as db from '../lib/db';
import { parsePhotoIds } from '../lib/parseIds';
import { getDeviceId } from '../lib/device';
import { lookupStudent, refreshReferenceData, retryFailed, startSyncLoop, syncPending } from '../lib/sync';
import type { LocalCustomEntry, LocalEntry, LocalSubmission, Photographer, Student } from '../lib/types';
import { PendingPanel, SyncedPanel } from './Panels';

function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = error.message;
    if (typeof message === 'string') return message;
  }
  return fallback;
}

function getRollLast4(student: Student): string {
  const suffix = student.roll_number.slice(-4);
  return /^\d{4}$/.test(suffix) ? suffix : '';
}

export default function EntryScreen() {
  const deviceId = getDeviceId();
  const [photographers, setPhotographers] = useState<Photographer[]>([]);
  const [photographerId, setPhotographerId] = useState('');
  const [digits, setDigits] = useState('');
  const [student, setStudent] = useState<Student | null>(null);
  const [branch, setBranch] = useState('');
  const [idsText, setIdsText] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [showTick, setShowTick] = useState(false);
  const [entries, setEntries] = useState<LocalSubmission[]>([]);
  const [candidates, setCandidates] = useState<Student[]>([]);
  const [customOpen, setCustomOpen] = useState(false);
  const [customSaving, setCustomSaving] = useState(false);
  const [customError, setCustomError] = useState<string | null>(null);
  const [customBranch, setCustomBranch] = useState('');
  const [customName, setCustomName] = useState('');
  const [customRoll, setCustomRoll] = useState('');
  const [customPhotoIds, setCustomPhotoIds] = useState('');
  const [clearDialogOpen, setClearDialogOpen] = useState(false);
  const [clearingLocalEntries, setClearingLocalEntries] = useState(false);

  const savingRef = useRef(false);
  const customSavingRef = useRef(false);
  const selectedStudentRef = useRef<Student | null>(null);
  const lastSubmissionRef = useRef<{ signature: string; at: number } | null>(null);
  const tickTimer = useRef<number | undefined>(undefined);
  const digitsRef = useRef<HTMLInputElement>(null);
  const idsRef = useRef<HTMLInputElement>(null);
  const branchRef = useRef<HTMLInputElement>(null);
  const customButtonRef = useRef<HTMLButtonElement>(null);
  const customBranchRef = useRef<HTMLInputElement>(null);
  const customNameRef = useRef<HTMLInputElement>(null);
  const customRollRef = useRef<HTMLInputElement>(null);
  const customPhotoIdsRef = useRef<HTMLInputElement>(null);

  // ---- reference data: photographers and individually cached students ----
  const applyPhotographers = useCallback((list: Photographer[]) => {
    setPhotographers(list);
    setPhotographerId((current) => current && list.some((p) => p.photographer_id === current) ? current : '');
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        applyPhotographers(await db.getPhotographers());
        await refreshReferenceData();
      } catch (error) {
        if (!cancelled && navigator.onLine) {
          setMessage(`Could not refresh reference data: ${getErrorMessage(error, 'connection error')}. Using this device's cached copy.`);
        }
      }
      if (cancelled) return;
      try {
        applyPhotographers(await db.getPhotographers());
      } catch (error) {
        setMessage(`Local reference data is unavailable: ${getErrorMessage(error, 'database error')}`);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [applyPhotographers]);

  // ---- this desk's local entries, kept live ----
  const reload = useCallback(async () => {
    try {
      const [normalEntries, customEntries] = await Promise.all([
        db.listEntriesForDevice(deviceId),
        db.listCustomEntriesForDevice(deviceId),
      ]);
      setEntries([...normalEntries, ...customEntries]
        .sort((a, b) => b.created_at.localeCompare(a.created_at)));
    } catch (error) {
      setMessage(`Could not read local entries: ${getErrorMessage(error, 'database error')}`);
    }
  }, [deviceId]);
  useEffect(() => {
    void reload();
    return db.subscribe(() => void reload());
  }, [reload]);

  // ---- automatic sync retries ----
  useEffect(() => startSyncLoop(deviceId, (error) => {
    setMessage(`Sync failed: ${error}`);
  }), [deviceId]);

  useEffect(() => () => window.clearTimeout(tickTimer.current), []);

  // ---- student lookup ----
  function clearStudent() {
    selectedStudentRef.current = null;
    setCandidates([]);
    setStudent(null);
    setBranch('');
  }

  function onDigitsChange(e: ChangeEvent<HTMLInputElement>) {
    const v = e.target.value.replace(/\D/g, '').slice(0, 4);
    setDigits(v);
    setMessage(null);
    const selectedStudent = selectedStudentRef.current;
    if (selectedStudent && v !== getRollLast4(selectedStudent)) clearStudent();
    if (candidates.length > 0) setCandidates([]);
  }

  async function lookup() {
    if (digits.length !== 4) {
      setMessage('Enter all 4 digits');
      return;
    }
    const searchedDigits = digits;
    try {
      const found = await lookupStudent(searchedDigits);
      if (digitsRef.current?.value !== searchedDigits) return;
      if (found.length === 0) {
        setMessage(`No student ends in ${searchedDigits}. Use Custom + if this student is not in the roster.`);
        return;
      }
      const matching = found.filter((candidate) => getRollLast4(candidate) === searchedDigits);
      if (matching.length === 0) {
        setMessage('Student lookup returned a record that does not match the entered digits. Search again.');
        return;
      }
      if (matching.length > 1) {
        setCandidates(matching);
        setMessage(null);
        return;
      }
      selectStudent(matching[0]);
    } catch (error) {
      setMessage(`Student lookup failed: ${getErrorMessage(error, 'Unexpected lookup error')}`);
    }
  }

  function selectStudent(s: Student) {
    const verifiedDigits = getRollLast4(s);
    if (!verifiedDigits) {
      setMessage('The selected student has an invalid roll number. Search again.');
      return;
    }
    selectedStudentRef.current = s;
    setCandidates([]);
    setDigits(verifiedDigits);
    if (digitsRef.current) digitsRef.current.value = verifiedDigits;
    setStudent(s);
    setBranch(s.branch ?? '');
    setMessage(null);
    requestAnimationFrame(() => idsRef.current?.focus());
  }

  function openCustom() {
    setCustomBranch('');
    setCustomName('');
    setCustomRoll('');
    setCustomPhotoIds('');
    setCustomError(null);
    setCustomOpen(true);
    requestAnimationFrame(() => customBranchRef.current?.focus());
  }

  function closeCustom() {
    if (customSavingRef.current) return;
    setCustomOpen(false);
    setCustomError(null);
    requestAnimationFrame(() => customButtonRef.current?.focus());
  }

  async function saveCustomEntry() {
    if (customSavingRef.current) return;
    const branchValue = customBranch.trim();
    const name = customName.replace(/\s+/g, ' ').trim();
    const roll = customRoll.replace(/\s+/g, '').toUpperCase();
    const photographer = photographers.find((item) => item.photographer_id === photographerId);

    if (!branchValue || branchValue.length > 200) {
      setCustomError('Enter a branch (up to 200 characters).');
      customBranchRef.current?.focus();
      return;
    }
    if (!name) {
      setCustomError('Enter the student name.');
      customNameRef.current?.focus();
      return;
    }
    if (name.length > 200) {
      setCustomError('Student name must be 200 characters or fewer.');
      customNameRef.current?.focus();
      return;
    }
    if (!/^[A-Z0-9]{5,20}$/.test(roll) || !/\d{4}$/.test(roll)) {
      setCustomError('Enter a full roll number (5–20 letters or digits) ending in 4 digits.');
      customRollRef.current?.focus();
      return;
    }
    if (!photographer) {
      setCustomError('Select a photographer on the entry screen before saving.');
      return;
    }
    const parsed = parsePhotoIds(customPhotoIds);
    if (parsed.error) {
      setCustomError(parsed.error);
      customPhotoIdsRef.current?.focus();
      return;
    }
    if (parsed.ids.some((id) => id <= 0)) {
      setCustomError('Photo IDs must be greater than zero.');
      customPhotoIdsRef.current?.focus();
      return;
    }

    customSavingRef.current = true;
    setCustomSaving(true);
    setCustomError(null);
    try {
      const entry: LocalCustomEntry = {
        entry_id: crypto.randomUUID(),
        device_id: deviceId,
        last4: roll.slice(-4),
        student_name: name,
        roll_number: roll,
        photographer_id: photographer.photographer_id,
        photographer_name: photographer.photographer_name,
        branch: branchValue,
        photo_ids: parsed.ids,
        photo_ids_raw: customPhotoIds.trim(),
        is_custom: true,
        created_at: new Date().toISOString(),
        sync_status: 'pending',
        synced_at: null,
        error: null,
        attempts: 0,
      };
      await db.saveCustomEntryLocal(entry);
      setCustomOpen(false);
      setMessage('Custom entry saved locally and queued for synchronization.');
      requestAnimationFrame(() => customButtonRef.current?.focus());
      void syncPending(deviceId).catch((error: unknown) => {
        setMessage(`Custom entry sync failed: ${getErrorMessage(error, 'unexpected synchronization error')}`);
      });
    } catch (error) {
      setCustomError(`Could not save this entry locally: ${getErrorMessage(error, 'storage error')}`);
    } finally {
      customSavingRef.current = false;
      setCustomSaving(false);
    }
  }

  function advanceDigits() {
    const selectedStudent = selectedStudentRef.current;
    if (selectedStudent && digitsRef.current?.value === getRollLast4(selectedStudent)) idsRef.current?.focus();
    else void lookup();
  }

  function onDigitsKey(e: KeyboardEvent<HTMLInputElement>) {
    if (candidates.length > 0 && /^[1-9]$/.test(e.key)) {
      const pick = candidates[Number(e.key) - 1];
      if (pick) {
        e.preventDefault();
        void selectStudent(pick);
      }
      return;
    }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (e.repeat) return;
    advanceDigits();
  }

  // ---- submit: local first, cloud second ----
  async function submit() {
    if (savingRef.current) return; // blocks double Enter / double click while a save is in flight
    const selectedStudent = selectedStudentRef.current;
    const verifiedDigits = selectedStudent ? getRollLast4(selectedStudent) : '';
    const currentDigits = digitsRef.current?.value ?? digits;
    if (!selectedStudent || !verifiedDigits || currentDigits !== verifiedDigits) {
      setMessage('Press Enter on the last 4 digits first');
      digitsRef.current?.focus();
      return;
    }
    const photographer = photographers.find((p) => p.photographer_id === photographerId);
    if (!photographer) {
      setMessage('Select a photographer');
      return;
    }
    const parsed = parsePhotoIds(idsText);
    if (parsed.error) {
      setMessage(parsed.error);
      idsRef.current?.focus();
      return;
    }

    savingRef.current = true;
    try {
      const isCustom = selectedStudent.local_only === true;
      const entryBranch = branch.trim() || selectedStudent.branch || '';
      if (isCustom && !entryBranch.trim()) {
        setMessage('Enter the branch for this custom entry');
        branchRef.current?.focus();
        return;
      }
      const signature = JSON.stringify([
        selectedStudent.student_id,
        photographer.photographer_id,
        entryBranch,
        parsed.ids,
      ]);
      const previousSubmission = lastSubmissionRef.current;
      if (previousSubmission
        && previousSubmission.signature === signature
        && Date.now() - previousSubmission.at < 1500) {
        setMessage('This entry was just saved. Wait before submitting the same photo IDs again.');
        savingRef.current = false;
        return;
      }

      const sharedEntry = {
        entry_id: crypto.randomUUID(),
        device_id: deviceId,
        last4: verifiedDigits,
        student_name: selectedStudent.student_name,
        roll_number: selectedStudent.roll_number,
        photographer_id: photographer.photographer_id,
        photographer_name: photographer.photographer_name,
        branch: entryBranch,
        photo_ids: parsed.ids,
        photo_ids_raw: idsText.trim(),
        created_at: new Date().toISOString(),
        sync_status: 'pending' as const,
        synced_at: null,
        error: null,
        attempts: 0,
      };

      if (isCustom) {
        const entry: LocalCustomEntry = { ...sharedEntry, is_custom: true };
        await db.saveCustomEntryLocal(entry);
      } else {
        const entry: LocalEntry = {
          ...sharedEntry,
          student_id: selectedStudent.student_id,
        };
        await db.saveEntryLocal(entry);
      }
      lastSubmissionRef.current = { signature, at: Date.now() };

      // From here on the entry is safely on this device, so (and only so) we confirm.
      setShowTick(true);
      window.clearTimeout(tickTimer.current);
      tickTimer.current = window.setTimeout(() => setShowTick(false), 1100);
      setDigits('');
      setIdsText('');
      clearStudent();
      setMessage(null);
      digitsRef.current?.focus();
      void syncPending(deviceId).catch((error: unknown) => {
        setMessage(`Sync failed: ${error instanceof Error ? error.message : 'unexpected synchronization error'}`);
      });
    } catch (err) {
      setMessage(`NOT SAVED: ${err instanceof Error ? err.message : 'local storage error'}. Try again.`);
    } finally {
      savingRef.current = false;
    }
  }

  function onIdsKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (e.repeat) return;
    void submit();
  }

  async function clearLocalEntries() {
    setClearingLocalEntries(true);
    try {
      const deleted = await db.deleteEntriesForDevice(deviceId);
      setClearDialogOpen(false);
      setMessage(`Removed ${deleted} local entries. Submissions already synced to Supabase remain there.`);
    } catch (error) {
      setMessage(`Could not clear local entries: ${error instanceof Error ? error.message : 'local database error'}`);
    } finally {
      setClearingLocalEntries(false);
    }
  }

  const lookedUp = student !== null;

  return (
    <div className="stage">
      <aside className="panel-left">
        <PendingPanel
          entries={entries}
          onRetry={() => void retryFailed(deviceId).catch((error: unknown) => {
            setMessage(`Retry failed: ${error instanceof Error ? error.message : 'local database error'}`);
          })}
        />
        <button
          type="button"
          className="clear-local"
          onClick={() => setClearDialogOpen(true)}
          disabled={entries.length === 0 || clearingLocalEntries}
        >
          Clear local test data ({entries.length})
        </button>
      </aside>

      <main className="main">
        <div className="row split">
          <label htmlFor="photographer" className="label">PHOTOGRAPHER</label>
          <select
            id="photographer"
            className="select"
            value={photographerId}
            onChange={(event) => setPhotographerId(event.target.value)}
          >
            <option value="" disabled>{photographers.length === 0 ? 'No photographers available' : 'Select photographer'}</option>
            {photographers.map((p) => (
              <option key={p.photographer_id} value={p.photographer_id}>
                {p.photographer_name}
              </option>
            ))}
          </select>
        </div>

        <div className="step">
          <div className="step-head">
            <span className={`badge ${lookedUp ? '' : 'active'}`}>1</span>
            <label htmlFor="digits" className={`label ${lookedUp ? '' : 'gold'}`}>LAST 4 DIGITS</label>
          </div>
          <div className="digits-row">
            <input
              id="digits"
              ref={digitsRef}
              className="digits"
              inputMode="numeric"
              autoComplete="off"
              autoFocus
              maxLength={4}
              value={digits}
              onChange={onDigitsChange}
              onKeyDown={onDigitsKey}
            />
            <button type="button" className="digits-enter" onClick={advanceDigits}>
              Search
            </button>
          </div>
          {candidates.length > 0 && (
            <div className="choose" role="group" aria-label="Pick the student">
              <span className="choose-title">More than one student ends in {digits}. Press the number or click.</span>
              {candidates.map((c, i) => (
                <button key={c.student_id} type="button" onClick={() => void selectStudent(c)}>
                  <span className="choose-n">{i + 1}</span>
                  <span className="choose-name">{c.student_name}</span>
                  <span className="choose-meta">{c.roll_number} · {c.branch ?? ''}</span>
                </button>
              ))}
            </div>
          )}
          <div className="student" aria-live="polite">
            <div className="who">
              <span className="name">
                {student ? student.student_name : ' '}
                {student?.local_only && <span className="tag">custom</span>}
              </span>
              <span className="roll-full">{student ? student.roll_number : ' '}</span>
            </div>
            <div className="branch">
              <label htmlFor="branch" className="label small">BRANCH</label>
              <input
                id="branch"
                ref={branchRef}
                className="plain dark"
                maxLength={200}
                value={branch}
                disabled={!student}
                readOnly
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    idsRef.current?.focus();
                  }
                }}
              />
            </div>
          </div>
        </div>

        <div className="step">
          <div className="step-head">
            <span className={`badge ${lookedUp ? 'active' : ''}`}>2</span>
            <label htmlFor="ids" className={`label ${lookedUp ? 'gold' : ''}`}>PHOTO IDS</label>
          </div>
          <input
            id="ids"
            ref={idsRef}
            className="ids-input"
            autoComplete="off"
            maxLength={10_000}
            placeholder="48-56, 60"
            value={idsText}
            onChange={(e) => {
              setIdsText(e.target.value);
              setMessage(null);
            }}
            onKeyDown={onIdsKey}
          />
        </div>

        {message && (
          <div className="notice" role="alert">{message}</div>
        )}

        <div className="main-actions">
          <button type="button" className="save" onClick={() => void submit()} disabled={!photographerId}>Save ↵</button>
          <div>
            <button ref={customButtonRef} type="button" className="ghost" onClick={openCustom}>Custom +</button>
          </div>
        </div>
      </main>

      <aside className="panel-right">
        <SyncedPanel entries={entries} />
      </aside>

      {showTick && (
        <div className="tick" role="status" aria-live="assertive">
          <div className="tick-circle">
            <svg width="72" height="72" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M5 12.5l4.5 4.5L19 7.5" />
            </svg>
          </div>
          <span className="tick-text">Saved</span>
        </div>
      )}
      {customOpen && (
        <div
          className="dialog-scrim"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeCustom();
          }}
        >
          <section
            className="custom-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="custom-entry-title"
            aria-describedby="custom-entry-description"
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                closeCustom();
              }
            }}
          >
            <header className="custom-dialog-head">
              <div>
                <span className="label small gold">MANUAL ENTRY</span>
                <h2 id="custom-entry-title">Add a custom entry</h2>
                <p id="custom-entry-description">Save an entry for a student who is not in the roster.</p>
              </div>
              <button
                type="button"
                className="dialog-close"
                aria-label="Close custom entry form"
                onClick={closeCustom}
                disabled={customSaving}
              >
                ×
              </button>
            </header>
            <form
              className="custom-form"
              onSubmit={(event) => {
                event.preventDefault();
                void saveCustomEntry();
              }}
            >
              <label className="field">
                <span className="label small">BRANCH</span>
                <input
                  ref={customBranchRef}
                  className="plain"
                  autoComplete="off"
                  maxLength={200}
                  value={customBranch}
                  onChange={(event) => { setCustomBranch(event.target.value); setCustomError(null); }}
                  aria-required="true"
                  placeholder="Enter branch"
                />
              </label>
              <label className="field">
                <span className="label small">STUDENT NAME</span>
                <input
                  ref={customNameRef}
                  className="plain"
                  autoComplete="name"
                  maxLength={200}
                  value={customName}
                  onChange={(event) => { setCustomName(event.target.value); setCustomError(null); }}
                  aria-required="true"
                  placeholder="Full name"
                />
              </label>
              <label className="field">
                <span className="label small">ROLL NUMBER</span>
                <input
                  ref={customRollRef}
                  className="plain mono"
                  autoComplete="off"
                  maxLength={20}
                  value={customRoll}
                  onChange={(event) => { setCustomRoll(event.target.value); setCustomError(null); }}
                  aria-required="true"
                  placeholder="Full roll number"
                />
              </label>
              <label className="field">
                <span className="label small">PHOTO IDS</span>
                <input
                  ref={customPhotoIdsRef}
                  className="plain mono"
                  autoComplete="off"
                  maxLength={10_000}
                  value={customPhotoIds}
                  onChange={(event) => { setCustomPhotoIds(event.target.value); setCustomError(null); }}
                  aria-required="true"
                  placeholder="48-56, 60"
                />
                <span className="field-hint">Enter IDs separated by commas, or use ranges like 48-56.</span>
              </label>
              <p className="custom-photographer">
                Photographer: <strong>{photographers.find((item) => item.photographer_id === photographerId)?.photographer_name ?? 'Not selected'}</strong>
              </p>
              {customError && <div className="custom-error" role="alert">{customError}</div>}
              <div className="dialog-actions">
                <button type="button" className="ghost" onClick={closeCustom} disabled={customSaving}>
                  Cancel
                </button>
                <button type="submit" className="custom-save" disabled={customSaving}>
                  {customSaving ? 'Saving…' : 'Save custom entry'}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}
      {clearDialogOpen && (
        <div className="dialog-scrim">
          <section className="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="clear-local-title">
            <h2 id="clear-local-title">Clear local test data?</h2>
            <p>
              This will delete {entries.length} local submission{entries.length === 1 ? '' : 's'} from this browser,
              including pending, failed, and custom entries. It does not change Supabase or the student roster.
              Submissions already synced to Supabase will remain there.
            </p>
            <div className="dialog-actions">
              <button type="button" className="ghost" onClick={() => setClearDialogOpen(false)} disabled={clearingLocalEntries}>
                Cancel
              </button>
              <button type="button" className="danger" onClick={() => void clearLocalEntries()} disabled={clearingLocalEntries}>
                {clearingLocalEntries ? 'Clearing…' : `Delete ${entries.length} local entries`}
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
