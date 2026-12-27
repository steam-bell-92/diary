export const CLOUD_STATE_TEXT = {
  unconfigured: 'Cloud not configured on this build',
  loading: 'Checking account…',
  'signed-out': 'Not signed in with Google',
  locked: 'Diary locked',
  'enrollment-available': 'Ready to enroll on this device',
  'binding-mismatch': 'Bound to a different Google account',
  'migration-required': 'Upgrade pages to v2 first',
  'not-bound': 'Cloud backup is off',
  'epoch-pending': 'Master-key rotation awaiting upload',
  'rekey-required': 'Re-enrollment required after key rotation',
  revoked: 'This device was revoked',
  preparing: 'Preparing encrypted sync…',
  conflict: 'Conflicts need your review',
  syncing: 'Syncing encrypted changes…',
  offline: 'Offline — changes queued locally',
  error: 'Sync error — local changes are safe',
  blocked: 'Sync is blocked',
  synced: 'Encrypted and synced',
};

export const CLOUD_SHORT_TEXT = {
  unconfigured: 'Local Only',
  loading: 'Cloud…',
  'signed-out': 'Cloud',
  locked: 'Cloud',
  'enrollment-available': 'Cloud Setup',
  'binding-mismatch': 'Account Mismatch',
  'migration-required': 'Upgrade Needed',
  'not-bound': 'Cloud Setup',
  'epoch-pending': 'Publishing Key',
  'rekey-required': 'Re-enroll',
  revoked: 'Revoked',
  preparing: 'Cloud',
  conflict: 'Conflict',
  syncing: 'Syncing…',
  offline: 'Offline',
  error: 'Sync Issue',
  blocked: 'Blocked',
  synced: 'Synced',
};

export function cloudStateText(state) {
  return CLOUD_STATE_TEXT[state] || 'Cloud';
}

export function cloudShortLabel(state, conflictCount = 0) {
  const base = CLOUD_SHORT_TEXT[state] || 'Cloud';
  if (
    conflictCount > 0 &&
    state !== 'unconfigured' &&
    state !== 'signed-out'
  ) {
    return `${base === 'Conflict' ? 'Conflicts' : base} (${conflictCount})`;
  }
  return base;
}

export function cloudBadgeTone(state) {
  if (state === 'synced') return 'good';
  if (
    state === 'offline' ||
    state === 'conflict' ||
    state === 'error' ||
    state === 'blocked' ||
    state === 'revoked' ||
    state === 'rekey-required' ||
    state === 'binding-mismatch' ||
    state === 'migration-required' ||
    state === 'epoch-pending'
  ) {
    return 'warn';
  }
  return 'neutral';
}
