/**
 * In-memory implementation of the encrypted cloud backend contract. It mirrors
 * the Supabase RPC/RLS rules (per-user isolation, active-device enforcement,
 * single-use pairing/key envelopes, append-only revisions, key epochs) and is
 * used only by automated tests.
 */

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function requireString(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${name} is required.`);
  }
  return value;
}

function validEnvelope(envelope) {
  return Boolean(
    envelope &&
      typeof envelope.wrappedKey === 'string' &&
      typeof envelope.iv === 'string' &&
      typeof envelope.salt === 'string' &&
      typeof envelope.iterations === 'number'
  );
}

function validRevision(revision) {
  return Boolean(
    revision &&
      typeof revision.id === 'string' &&
      revision.id &&
      typeof revision.recordId === 'string' &&
      revision.recordId &&
      typeof revision.ciphertext === 'string' &&
      revision.ciphertext &&
      typeof revision.iv === 'string' &&
      revision.iv
  );
}

export class MemoryCloudService {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.accounts = new Map(); // userId -> account
    this.devices = new Map(); // deviceId -> device
    this.pairingRequests = new Map(); // requestId -> request
    this.keyEnvelopes = new Map(); // envelopeId -> envelope
    this.revisions = []; // append-only rows with server seq
    this.seq = 0;
    this.revisionListeners = new Map(); // userId -> Set(cb)
    this.envelopeListeners = new Map(); // userId -> Set(cb)
    this.offline = false;
    this.calls = []; // captured outbound operations for privacy assertions
  }

  forUser(userId) {
    requireString(userId, 'userId');
    return new MemoryCloudBackend(this, userId);
  }
}

class MemoryCloudBackend {
  constructor(service, userId) {
    this.service = service;
    this.userId = userId;
  }

  _guard(method, args) {
    if (this.service.offline) {
      throw new Error('Network unavailable.');
    }
    this.service.calls.push({ method, args: clone(args), userId: this.userId });
  }

  _account() {
    return this.service.accounts.get(this.userId) || null;
  }

  _deviceOwned(deviceId) {
    const device = this.service.devices.get(deviceId);
    if (!device || device.userId !== this.userId) {
      throw new Error('Device is not registered to this account.');
    }
    return device;
  }

  _activeDevice(deviceId) {
    const device = this._deviceOwned(deviceId);
    if (device.status === 'revoked') throw new Error('Device has been revoked.');
    if (device.status !== 'active') throw new Error('Device is not active.');
    return device;
  }

  _notifyRevision() {
    const listeners = this.service.revisionListeners.get(this.userId);
    if (listeners) listeners.forEach((cb) => cb());
  }

  _notifyEnvelope() {
    const listeners = this.service.envelopeListeners.get(this.userId);
    if (listeners) listeners.forEach((cb) => cb());
  }

  async getAccountKey(options = {}) {
    this._guard('getAccountKey', options);
    const account = this._account();
    if (!account) return null;
    return {
      keyEpoch: account.keyEpoch,
      recoveryEnvelope: clone(account.recoveryEnvelope),
      updatedAt: account.updatedAt,
    };
  }

  async registerDevice(deviceInput, options = {}) {
    this._guard('registerDevice', { deviceInput, options });
    if (!deviceInput || !deviceInput.id) throw new Error('Device id is required.');
    requireString(deviceInput.publicKeyJwk?.x, 'Device public key');

    const existing = this.service.devices.get(deviceInput.id);
    if (existing) {
      if (existing.userId !== this.userId) {
        throw new Error('Device id belongs to another account.');
      }
      if (existing.status === 'revoked') {
        throw new Error('Device has been revoked.');
      }
      if (JSON.stringify(existing.publicKeyJwk) !== JSON.stringify(deviceInput.publicKeyJwk)) {
        throw new Error('Device public key does not match its registration.');
      }
      existing.name = String(deviceInput.name || existing.name).slice(0, 80);
      existing.platform = deviceInput.platform || existing.platform;
      if (existing.status === 'pending') {
        // Mirrors register_device: only a pending device is promoted to active
        // and current account epoch (recovery-key enrollment path). An already
        // active stale device is never promoted by re-registering.
        existing.status = 'active';
        existing.keyEpoch = this._account()?.keyEpoch ?? 0;
        existing.lastSyncAt = this.service.now();
      }
      return clone({ id: existing.id, status: existing.status });
    }

    const account = this._account();
    const now = this.service.now();
    const device = {
      id: deviceInput.id,
      userId: this.userId,
      name: String(deviceInput.name || 'Browser device').slice(0, 80),
      platform: deviceInput.platform || 'web',
      publicKeyJwk: clone(deviceInput.publicKeyJwk),
      keyEpoch: account ? account.keyEpoch : 0,
      status: 'active',
      registeredAt: now,
      lastSyncAt: now,
      revokedAt: null,
    };
    this.service.devices.set(device.id, device);
    return clone({ id: device.id, status: device.status });
  }

  async publishRecoveryEnvelope({ deviceId, keyEpoch, recoveryEnvelope }, options = {}) {
    this._guard('publishRecoveryEnvelope', { deviceId, keyEpoch, recoveryEnvelope, ...options });
    const device = this._activeDevice(deviceId);
    if (!validEnvelope(recoveryEnvelope)) {
      throw new Error('Recovery envelope is invalid.');
    }
    const account = this._account();
    const now = this.service.now();
    if (!account) {
      if (options.allowCreate === false) {
        throw new Error('Cloud diary account is not initialized.');
      }
      const created = {
        userId: this.userId,
        keyEpoch: 0,
        recoveryEnvelope: clone(recoveryEnvelope),
        createdAt: now,
        updatedAt: now,
      };
      this.service.accounts.set(this.userId, created);
      return { keyEpoch: created.keyEpoch, updatedAt: created.updatedAt };
    }
    if (device.keyEpoch !== account.keyEpoch) {
      throw new Error('Device key epoch is stale; this device must re-enroll or rotate.');
    }
    if (Number(keyEpoch) !== account.keyEpoch) {
      throw new Error('Key epoch does not match the current cloud account.');
    }
    account.recoveryEnvelope = clone(recoveryEnvelope);
    account.updatedAt = now;
    return { keyEpoch: account.keyEpoch, updatedAt: account.updatedAt };
  }

  async rotateAccountKey({ deviceId, expectedKeyEpoch, recoveryEnvelope }, options = {}) {
    this._guard('rotateAccountKey', { deviceId, expectedKeyEpoch, recoveryEnvelope, ...options });
    const device = this._activeDevice(deviceId);
    if (!validEnvelope(recoveryEnvelope)) {
      throw new Error('Recovery envelope is invalid.');
    }
    const account = this._account();
    if (!account) throw new Error('Cloud diary account is not initialized.');
    if (device.keyEpoch !== account.keyEpoch) {
      throw new Error('Device key epoch is stale; this device must re-enroll or rotate.');
    }
    if (account.keyEpoch !== expectedKeyEpoch) {
      throw new Error('Cloud key epoch changed on another device. Synchronize first.');
    }
    const now = this.service.now();
    const nextEpoch = account.keyEpoch + 1;
    account.keyEpoch = nextEpoch;
    account.recoveryEnvelope = clone(recoveryEnvelope);
    account.updatedAt = now;
    // Mirrors rotate_account_key: only the calling device's epoch advances.
    device.keyEpoch = nextEpoch;
    device.lastSyncAt = now;

    // Old epoch envelopes and pending pairing requests can no longer be used.
    for (const envelope of this.service.keyEnvelopes.values()) {
      if (
        envelope.userId === this.userId &&
        !envelope.consumedAt &&
        envelope.keyEpoch !== nextEpoch
      ) {
        envelope.expiredAt = now;
        envelope.revokedAt = now;
      }
    }
    for (const request of this.service.pairingRequests.values()) {
      if (
        request.userId === this.userId &&
        request.status === 'pending'
      ) {
        request.status = 'cancelled';
        request.consumedAt = now;
      }
    }
    return { keyEpoch: nextEpoch, updatedAt: now };
  }

  async listDevices(options = {}) {
    this._guard('listDevices', options);
    return Array.from(this.service.devices.values())
      .filter((d) => d.userId === this.userId)
      .sort((a, b) => a.registeredAt - b.registeredAt)
      .map((d) => clone(d));
  }

  async getDevice(deviceId, options = {}) {
    this._guard('getDevice', { deviceId, ...options });
    const device = this.service.devices.get(deviceId);
    if (!device || device.userId !== this.userId) return null;
    return clone(device);
  }

  async updateDeviceName(deviceId, name, options = {}) {
    this._guard('updateDeviceName', { deviceId, name, ...options });
    const device = this._activeDevice(deviceId);
    device.name = String(name || '').trim().slice(0, 80) || device.name;
    return clone(device);
  }

  async removeDevice(deviceId, options = {}) {
    this._guard('removeDevice', { deviceId, ...options });
    const device = this._deviceOwned(deviceId);
    // Mirrors remove_unused_device: only revoked, history-free devices can be
    // pruned. Active devices stay registered (Sign out disconnects locally).
    if (device.status !== 'revoked') {
      throw new Error('Only revoked devices can be removed.');
    }
    const hasRevisions = this.service.revisions.some(
      (row) => row.userId === this.userId && row.deviceId === deviceId
    );
    const hasEnvelopes = Array.from(this.service.keyEnvelopes.values()).some(
      (env) =>
        env.userId === this.userId &&
        (env.sourceDeviceId === deviceId || env.targetDeviceId === deviceId)
    );
    if (hasRevisions || hasEnvelopes) {
      throw new Error('Device has cryptographic history and cannot be removed.');
    }
    this.service.devices.delete(deviceId);
  }

  async revokeDevice(actorDeviceId, targetDeviceId, options = {}) {
    this._guard('revokeDevice', { actorDeviceId, targetDeviceId, ...options });
    this._activeDevice(actorDeviceId);
    if (actorDeviceId === targetDeviceId) {
      throw new Error('Use Sign out to disconnect this device.');
    }
    const target = this._deviceOwned(targetDeviceId);
    if (target.status !== 'revoked') {
      target.status = 'revoked';
      target.revokedAt = this.service.now();
    }
    for (const request of this.service.pairingRequests.values()) {
      if (
        request.userId === this.userId &&
        request.deviceId === targetDeviceId &&
        request.status === 'pending'
      ) {
        request.status = 'cancelled';
        request.consumedAt = this.service.now();
      }
    }
    return clone(target);
  }

  async createPairingRequest(input, options = {}) {
    this._guard('createPairingRequest', input, options);
    requireString(input?.requestId, 'requestId');
    requireString(input.deviceId, 'deviceId');
    requireString(input.devicePublicKeyJwk?.x, 'device public key');
    requireString(input.ephemeralPublicKeyJwk?.x, 'ephemeral public key');
    requireString(input.tokenHash, 'token hash');
    if (typeof input.expiresAt !== 'number') throw new Error('expiresAt is required.');
    const now = this.service.now();
    if (input.expiresAt <= now) throw new Error('Pairing request expiry must be in the future.');
    if (input.expiresAt > now + 15 * 60 * 1000) {
      throw new Error('Pairing request lifetime is too long.');
    }

    const existingDevice = this.service.devices.get(input.deviceId);
    if (existingDevice) {
      if (existingDevice.userId !== this.userId) {
        throw new Error('Device id belongs to another account.');
      }
      if (existingDevice.status === 'active') {
        throw new Error('This device is already authorized.');
      }
      if (existingDevice.status === 'revoked') {
        throw new Error('This device has been revoked.');
      }
    } else {
      this.service.devices.set(input.deviceId, {
        id: input.deviceId,
        userId: this.userId,
        name: String(input.deviceName || 'New device').slice(0, 80),
        platform: input.platform || 'web',
        publicKeyJwk: clone(input.devicePublicKeyJwk),
        keyEpoch: this._account()?.keyEpoch || 0,
        status: 'pending',
        registeredAt: now,
        lastSyncAt: null,
        revokedAt: null,
      });
    }

    // Cancel older pending requests for the same device so only one QR code lives.
    for (const request of this.service.pairingRequests.values()) {
      if (
        request.userId === this.userId &&
        request.deviceId === input.deviceId &&
        request.status === 'pending'
      ) {
        request.status = 'cancelled';
        request.consumedAt = now;
      }
    }

    const request = {
      id: input.requestId,
      userId: this.userId,
      deviceId: input.deviceId,
      deviceName: String(input.deviceName || 'New device').slice(0, 80),
      platform: input.platform || 'web',
      devicePublicKeyJwk: clone(input.devicePublicKeyJwk),
      ephemeralPublicKeyJwk: clone(input.ephemeralPublicKeyJwk),
      tokenHash: input.tokenHash,
      keyEpoch: this._account()?.keyEpoch ?? 0,
      expiresAt: input.expiresAt,
      status: 'pending',
      createdAt: now,
      consumedAt: null,
      approvedByDeviceId: null,
    };
    this.service.pairingRequests.set(request.id, request);
    return clone(request);
  }

  async getPairingRequest(requestId, options = {}) {
    this._guard('getPairingRequest', { requestId, ...options });
    const request = this.service.pairingRequests.get(requestId);
    if (!request || request.userId !== this.userId) return null;
    return clone(request);
  }

  async approvePairingRequest({ requestId, trustedDeviceId, envelope }, options = {}) {
    this._guard('approvePairingRequest', { requestId, trustedDeviceId, envelope, ...options });
    const trustedDevice = this._activeDevice(trustedDeviceId);
    requireString(envelope?.id, 'envelope id');
    requireString(envelope?.ciphertext, 'envelope ciphertext');
    requireString(envelope?.iv, 'envelope iv');
    requireString(envelope?.salt, 'envelope salt');
    requireString(envelope?.ephemeralPublicKeyJwk?.x, 'envelope ephemeral public key');

    const request = this.service.pairingRequests.get(requestId);
    if (!request || request.userId !== this.userId) {
      throw new Error('Pairing request was not found.');
    }
    const now = this.service.now();
    if (request.status !== 'pending' || request.consumedAt) {
      throw new Error('Pairing request has already been used or cancelled.');
    }
    if (request.expiresAt <= now) {
      request.status = 'expired';
      request.consumedAt = now;
      throw new Error('Pairing request has expired.');
    }
    const account = this._account();
    if (!account) throw new Error('Cloud diary account is not initialized.');
    if (trustedDevice.keyEpoch !== account.keyEpoch) {
      throw new Error('Trusted device key epoch is stale; synchronize or re-enroll first.');
    }
    if (envelope.keyEpoch !== account.keyEpoch || request.keyEpoch !== account.keyEpoch) {
      throw new Error('Pairing request key epoch does not match the account.');
    }
    const targetDevice = this._deviceOwned(request.deviceId);
    if (targetDevice.status !== 'pending') {
      throw new Error('Target device is not waiting for pairing.');
    }
    if (this.service.keyEnvelopes.has(envelope.id)) {
      throw new Error('Key envelope already exists.');
    }

    const stored = {
      id: envelope.id,
      userId: this.userId,
      requestId,
      targetDeviceId: request.deviceId,
      sourceDeviceId: trustedDeviceId,
      ephemeralPublicKeyJwk: clone(envelope.ephemeralPublicKeyJwk),
      salt: envelope.salt,
      iv: envelope.iv,
      ciphertext: envelope.ciphertext,
      keyEpoch: envelope.keyEpoch,
      createdAt: now,
      expiresAt: now + 10 * 60 * 1000,
      consumedAt: null,
      revokedAt: null,
    };
    this.service.keyEnvelopes.set(stored.id, stored);
    request.status = 'approved';
    request.consumedAt = now;
    request.approvedByDeviceId = trustedDeviceId;
    this._notifyEnvelope();
    return clone(stored);
  }

  async listPendingKeyEnvelopes(deviceId, options = {}) {
    this._guard('listPendingKeyEnvelopes', { deviceId, ...options });
    const device = this._deviceOwned(deviceId);
    if (device.status === 'revoked') throw new Error('Device has been revoked.');
    const now = this.service.now();
    return Array.from(this.service.keyEnvelopes.values())
      .filter(
        (envelope) =>
          envelope.userId === this.userId &&
          envelope.targetDeviceId === deviceId &&
          !envelope.consumedAt &&
          !envelope.revokedAt &&
          envelope.expiresAt > now
      )
      .map((envelope) => clone(envelope));
  }

  async confirmDeviceEnrollment({ deviceId, envelopeId }, options = {}) {
    this._guard('confirmDeviceEnrollment', { deviceId, envelopeId, ...options });
    const device = this._deviceOwned(deviceId);
    if (device.status === 'revoked') throw new Error('Device has been revoked.');
    const envelope = this.service.keyEnvelopes.get(envelopeId);
    if (
      !envelope ||
      envelope.userId !== this.userId ||
      envelope.targetDeviceId !== deviceId
    ) {
      throw new Error('Key envelope was not found.');
    }
    const now = this.service.now();
    if (envelope.consumedAt || envelope.revokedAt) {
      throw new Error('Key envelope has already been used.');
    }
    if (envelope.expiresAt <= now) {
      throw new Error('Key envelope has expired. Generate a new pairing code.');
    }
    const account = this._account();
    if (!account || account.keyEpoch !== envelope.keyEpoch) {
      throw new Error('Key envelope epoch is no longer valid.');
    }
    if (device.status === 'active') {
      throw new Error('Device is already active.');
    }
    envelope.consumedAt = now;
    device.status = 'active';
    device.keyEpoch = account.keyEpoch;
    device.lastSyncAt = now;
    this._notifyEnvelope();
    return clone(device);
  }

  async syncPush({ deviceId, revision }, options = {}) {
    this._guard('syncPush', { deviceId, revision, ...options });
    const device = this._activeDevice(deviceId);
    if (!validRevision(revision)) throw new Error('Sync revision is invalid.');
    if (revision.deviceId !== deviceId) {
      throw new Error('Revision device does not match the sending device.');
    }
    const account = this._account();
    if (!account) throw new Error('Cloud diary account is not initialized.');
    if (device.keyEpoch !== account.keyEpoch) {
      throw new Error('Device key epoch is stale; this device must re-enroll or rotate.');
    }
    if (revision.keyEpoch !== account.keyEpoch) {
      throw new Error('Key epoch is stale; this device must re-enroll or rotate.');
    }
    if (
      typeof revision.ciphertext !== 'string' ||
      revision.ciphertext.length > 4 * 1024 * 1024
    ) {
      throw new Error('Revision payload exceeds the allowed size.');
    }

    if (revision.parentRevisionId) {
      const parent = this.service.revisions.find(
        (row) => row.id === revision.parentRevisionId && row.userId === this.userId
      );
      if (!parent || parent.recordId !== revision.recordId) {
        throw new Error('Parent revision does not belong to this record.');
      }
    }

    const existing = this.service.revisions.find(
      (row) => row.id === revision.id && row.userId === this.userId
    );
    if (existing) {
      if (
        existing.recordId !== revision.recordId ||
        existing.ciphertext !== revision.ciphertext ||
        existing.iv !== revision.iv ||
        existing.parentRevisionId !== (revision.parentRevisionId ?? null)
      ) {
        throw new Error('Revision id was reused with different contents.');
      }
      return { id: existing.id, seq: existing.seq, duplicate: true };
    }

    this.service.seq += 1;
    const row = {
      seq: this.service.seq,
      id: revision.id,
      userId: this.userId,
      recordId: revision.recordId,
      parentRevisionId: revision.parentRevisionId ?? null,
      deviceId,
      keyEpoch: revision.keyEpoch,
      ciphertext: revision.ciphertext,
      iv: revision.iv,
      clientCreatedAt: revision.clientCreatedAt || new Date().toISOString(),
    };
    this.service.revisions.push(row);
    device.lastSyncAt = this.service.now();
    this._notifyRevision();
    return { id: row.id, seq: row.seq, duplicate: false };
  }

  async syncPull({ deviceId, afterSeq = 0, limit = 200 }, options = {}) {
    this._guard('syncPull', { deviceId, afterSeq, limit, ...options });
    this._activeDevice(deviceId);
    const account = this._account();
    if (!account) return { revisions: [], keyEpoch: 0 };
    const max = Math.max(1, Math.min(Number(limit) || 200, 500));
    const revisions = this.service.revisions
      .filter(
        (row) =>
          row.userId === this.userId &&
          row.keyEpoch === account.keyEpoch &&
          row.seq > afterSeq
      )
      .sort((a, b) => a.seq - b.seq)
      .slice(0, max)
      .map((row) => ({
        id: row.id,
        recordId: row.recordId,
        parentRevisionId: row.parentRevisionId,
        deviceId: row.deviceId,
        keyEpoch: row.keyEpoch,
        ciphertext: row.ciphertext,
        iv: row.iv,
        seq: row.seq,
        clientCreatedAt: row.clientCreatedAt,
      }));
    return { revisions, keyEpoch: account.keyEpoch };
  }

  async subscribeRevisions(_deviceId, callback) {
    const set = this.service.revisionListeners.get(this.userId) || new Set();
    set.add(callback);
    this.service.revisionListeners.set(this.userId, set);
    return () => set.delete(callback);
  }

  async subscribeKeyEnvelopes(_deviceId, callback) {
    const set = this.service.envelopeListeners.get(this.userId) || new Set();
    set.add(callback);
    this.service.envelopeListeners.set(this.userId, set);
    return () => set.delete(callback);
  }
}

export { validEnvelope };
