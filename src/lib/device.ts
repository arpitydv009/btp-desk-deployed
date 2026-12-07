const KEY = 'btp_device_id';

/** Stable id for this browser profile (one desk). Stored locally, never shared between browsers. */
export function getDeviceId(): string {
  let id = localStorage.getItem(KEY);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(KEY, id);
  }
  return id;
}

export function getDeviceLabel(): string {
  return `Desk ${getDeviceId().slice(0, 4)}`;
}
