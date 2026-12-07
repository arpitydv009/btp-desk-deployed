export type SyncStatus = 'pending' | 'synced' | 'failed' | 'roster_required';

export interface Student {
  student_id: string;
  roll_number: string;
  last4: string;
  student_name: string;
  email: string | null;
  branch: string | null;
  local_only?: boolean;
}

export interface Photographer {
  photographer_id: string;
  photographer_name: string;
}

export interface LocalSubmission {
  entry_id: string;
  device_id: string;
  last4: string;
  student_name: string;
  roll_number: string;
  photographer_id: string;
  photographer_name: string;
  branch: string;
  photo_ids: number[];
  photo_ids_raw: string;
  is_custom?: boolean;
  created_at: string;
  sync_status: SyncStatus;
  synced_at: string | null;
  error: string | null;
  attempts: number;
}

export interface LocalEntry extends LocalSubmission {
  student_id: string;
}

export interface LocalCustomEntry extends LocalSubmission {
  is_custom: true;
}
