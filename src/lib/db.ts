// Local database (IndexedDB). Every submission lands here first.
import type { LocalCustomEntry, LocalEntry, Photographer, Student } from './types';

const DB_NAME = 'btp-desk';
const DB_VERSION = 4;

let dbPromise: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (event) => {
        const database = req.result;
        const transaction = req.transaction;
        if (!transaction) {
          reject(new Error('Could not upgrade the local database'));
          return;
        }

        const entries = database.objectStoreNames.contains('entries')
          ? transaction.objectStore('entries')
          : database.createObjectStore('entries', { keyPath: 'entry_id' });
        if (!entries.indexNames.contains('by_device')) entries.createIndex('by_device', 'device_id');
        if (!entries.indexNames.contains('by_student')) entries.createIndex('by_student', 'student_id');

        const students = database.objectStoreNames.contains('students')
          ? transaction.objectStore('students')
          : database.createObjectStore('students', { keyPath: 'student_id' });
        if (!students.indexNames.contains('by_last4')) students.createIndex('by_last4', 'last4');

        if (!database.objectStoreNames.contains('photographers')) {
          database.createObjectStore('photographers', { keyPath: 'photographer_id' });
        }

        const customEntries = database.objectStoreNames.contains('custom_entries')
          ? transaction.objectStore('custom_entries')
          : database.createObjectStore('custom_entries', { keyPath: 'entry_id' });
        if (!customEntries.indexNames.contains('by_device')) customEntries.createIndex('by_device', 'device_id');

        if (eventOldStudentSchema((event as IDBVersionChangeEvent).oldVersion, database.version)) {
          const cursorRequest = students.openCursor();
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (!cursor) return;
            const student = cursor.value as Student & { name?: string };
            if (!student.student_name && student.name) {
              const { name, ...rest } = student;
              cursor.update({ ...rest, student_name: name });
            }
            cursor.continue();
          };
        }
      };
      req.onsuccess = () => {
        req.result.onversionchange = () => req.result.close();
        resolve(req.result);
      };
      req.onerror = () => reject(req.error ?? new Error('Could not open the local database'));
      req.onblocked = () => reject(new Error('Close other BTP Desk tabs to update local storage'));
    }).catch((error: unknown) => {
      dbPromise = null;
      throw error;
    });
  }
  return dbPromise!;
}

function eventOldStudentSchema(oldVersion: number, newVersion: number): boolean {
  return oldVersion > 0 && oldVersion < newVersion;
}

function reqP<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Local database request failed'));
  });
}

function txDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Local database transaction failed'));
    transaction.onabort = () => reject(transaction.error ?? new Error('Local database write was aborted'));
  });
}

const listeners = new Set<() => void>();
const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('btp-desk') : null;
channel?.addEventListener('message', () => listeners.forEach((listener) => listener()));

function notify() {
  listeners.forEach((listener) => listener());
  channel?.postMessage('changed');
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export async function saveEntryLocal(entry: LocalEntry): Promise<void> {
  const database = await open();
  const transaction = database.transaction('entries', 'readwrite', { durability: 'strict' });
  transaction.objectStore('entries').add(entry);
  await txDone(transaction);
  notify();
}

export async function saveCustomEntryLocal(entry: LocalCustomEntry): Promise<void> {
  const database = await open();
  const transaction = database.transaction('custom_entries', 'readwrite', { durability: 'strict' });
  transaction.objectStore('custom_entries').add(entry);
  await txDone(transaction);
  notify();
}

export async function updateEntry(entryId: string, patch: Partial<LocalEntry>): Promise<void> {
  const database = await open();
  const transaction = database.transaction('entries', 'readwrite', { durability: 'strict' });
  const store = transaction.objectStore('entries');
  const current = await reqP(store.get(entryId)) as LocalEntry | undefined;
  if (current) store.put({ ...current, ...patch });
  await txDone(transaction);
  notify();
}

export async function updateCustomEntry(entryId: string, patch: Partial<LocalCustomEntry>): Promise<void> {
  const database = await open();
  const transaction = database.transaction('custom_entries', 'readwrite', { durability: 'strict' });
  const store = transaction.objectStore('custom_entries');
  const current = await reqP(store.get(entryId)) as LocalCustomEntry | undefined;
  if (current) store.put({ ...current, ...patch });
  await txDone(transaction);
  notify();
}

export async function listEntriesForDevice(deviceId: string): Promise<LocalEntry[]> {
  const database = await open();
  const rows = await reqP(database.transaction('entries').objectStore('entries').index('by_device').getAll(IDBKeyRange.only(deviceId))) as LocalEntry[];
  return rows.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export async function listCustomEntriesForDevice(deviceId: string): Promise<LocalCustomEntry[]> {
  const database = await open();
  const rows = await reqP(database.transaction('custom_entries').objectStore('custom_entries').index('by_device').getAll(IDBKeyRange.only(deviceId))) as LocalCustomEntry[];
  return rows.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export async function deleteEntriesForDevice(deviceId: string): Promise<number> {
  const database = await open();
  const transaction = database.transaction(['entries', 'custom_entries'], 'readwrite');
  let deleted = 0;
  for (const storeName of ['entries', 'custom_entries']) {
    const store = transaction.objectStore(storeName);
    const request = store.index('by_device').openKeyCursor(IDBKeyRange.only(deviceId));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      store.delete(cursor.primaryKey);
      deleted += 1;
      cursor.continue();
    };
  }
  await txDone(transaction);
  notify();
  return deleted;
}

export async function findStudentsByLast4(last4: string): Promise<Student[]> {
  const database = await open();
  const store = database.transaction('students').objectStore('students');
  const students = await reqP(store.index('by_last4').getAll(IDBKeyRange.only(last4))) as Student[];
  return students;
}

export async function putStudent(student: Student): Promise<void> {
  const database = await open();
  const transaction = database.transaction('students', 'readwrite');
  transaction.objectStore('students').put(student);
  await txDone(transaction);
}

export async function replaceStudents(students: Student[]): Promise<void> {
  const database = await open();
  const transaction = database.transaction('students', 'readwrite');
  const store = transaction.objectStore('students');
  store.clear();
  for (const student of students) store.put(student);
  await txDone(transaction);
}

export async function replacePhotographers(photographers: Photographer[]): Promise<void> {
  const database = await open();
  const transaction = database.transaction('photographers', 'readwrite');
  const store = transaction.objectStore('photographers');
  store.clear();
  for (const photographer of photographers) store.put(photographer);
  await txDone(transaction);
}

export async function getPhotographers(): Promise<Photographer[]> {
  const database = await open();
  const photographers = await reqP(database.transaction('photographers').objectStore('photographers').getAll()) as Photographer[];
  return photographers.sort((a, b) => a.photographer_name.localeCompare(b.photographer_name));
}
