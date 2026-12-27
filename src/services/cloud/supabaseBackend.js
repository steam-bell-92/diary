/**
 * Supabase-backed cloud repository. All security-critical operations go through
 * SECURITY DEFINER PostgreSQL RPCs that authenticate the caller with auth.uid()
 * and enforce active-device / account ownership / single-use rules. The browser
 * never supplies its own user id for writes.
 */
function unwrapRpc(data, error, label) {
  if (error) {
    const err = new Error(error.message || `${label} failed.`);
    err.code = error.code;
    throw err;
  }
  return data;
}

function mapDevice(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    platform: row.platform,
    publicKeyJwk: row.public_key_jwk,
    keyEpoch: row.key_epoch,
    status: row.status,
    registeredAt: new Date(row.registered_at).getTime(),
    lastSyncAt: row.last_sync_at ? new Date(row.last_sync_at).getTime() : null,
    revokedAt: row.revoked_at ? new Date(row.revoked_at).getTime() : null,
  };
}

function mapPairingRequest(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    deviceId: row.device_id,
    deviceName: row.device_name,
    platform: row.platform,
    devicePublicKeyJwk: row.device_public_key_jwk,
    ephemeralPublicKeyJwk: row.ephemeral_public_key_jwk,
    tokenHash: row.token_hash,
    keyEpoch: row.key_epoch,
    expiresAt: new Date(row.expires_at).getTime(),
    status: row.status,
    createdAt: new Date(row.created_at).getTime(),
    consumedAt: row.consumed_at ? new Date(row.consumed_at).getTime() : null,
    approvedByDeviceId: row.approved_by_device_id || null,
  };
}

function mapEnvelope(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    requestId: row.request_id,
    targetDeviceId: row.target_device_id,
    sourceDeviceId: row.source_device_id,
    ephemeralPublicKeyJwk: row.ephemeral_public_key_jwk,
    salt: row.salt,
    iv: row.iv,
    ciphertext: row.ciphertext,
    keyEpoch: row.key_epoch,
    createdAt: new Date(row.created_at).getTime(),
    expiresAt: new Date(row.expires_at).getTime(),
    consumedAt: row.consumed_at ? new Date(row.consumed_at).getTime() : null,
    revokedAt: row.revoked_at ? new Date(row.revoked_at).getTime() : null,
  };
}

export class SupabaseCloudBackend {
  constructor({ client, userId }) {
    if (!client) throw new Error('Supabase client is required.');
    if (!userId) throw new Error('Authenticated user is required.');
    this.client = client;
    this.userId = userId;
  }

  async _rpc(fn, params) {
    try {
      const { data, error } = await this.client.rpc(fn, params);
      return unwrapRpc(data, error, fn);
    } catch (err) {
      if (err?.message === 'Failed to fetch' || err?.name === 'TypeError') {
        throw new Error('Network unavailable.');
      }
      throw err;
    }
  }

  async getAccountKey() {
    const { data, error } = await this.client
      .from('diary_accounts')
      .select('key_epoch, recovery_envelope, updated_at')
      .eq('user_id', this.userId)
      .maybeSingle();
    if (error) throw new Error(error.message || 'Unable to read cloud account.');
    if (!data) return null;
    return {
      keyEpoch: data.key_epoch,
      recoveryEnvelope: data.recovery_envelope,
      updatedAt: new Date(data.updated_at).getTime(),
    };
  }

  async registerDevice(deviceInput) {
    const data = await this._rpc('register_device', {
      p_device_id: deviceInput.id,
      p_name: deviceInput.name,
      p_platform: deviceInput.platform,
      p_public_key_jwk: deviceInput.publicKeyJwk,
    });
    return { id: data.id, status: data.status };
  }

  async publishRecoveryEnvelope(
    { deviceId, keyEpoch, recoveryEnvelope },
    options = {}
  ) {
    return this._rpc('publish_recovery_envelope', {
      p_device_id: deviceId,
      p_key_epoch: keyEpoch,
      p_recovery_envelope: recoveryEnvelope,
      p_allow_create: Boolean(options.allowCreate),
    });
  }

  async rotateAccountKey({ deviceId, expectedKeyEpoch, recoveryEnvelope }) {
    return this._rpc('rotate_account_key', {
      p_device_id: deviceId,
      p_expected_key_epoch: expectedKeyEpoch,
      p_recovery_envelope: recoveryEnvelope,
    });
  }

  async listDevices() {
    const { data, error } = await this.client
      .from('devices')
      .select('*')
      .eq('user_id', this.userId)
      .order('registered_at', { ascending: true });
    if (error) throw new Error(error.message || 'Unable to list devices.');
    return (data || []).map(mapDevice);
  }

  async getDevice(deviceId) {
    const { data, error } = await this.client
      .from('devices')
      .select('*')
      .eq('id', deviceId)
      .eq('user_id', this.userId)
      .maybeSingle();
    if (error) throw new Error(error.message || 'Unable to read device.');
    return mapDevice(data);
  }

  async updateDeviceName(deviceId, name) {
    const data = await this._rpc('rename_device', {
      p_device_id: deviceId,
      p_name: name,
    });
    return mapDevice(data);
  }

  async removeDevice(deviceId) {
    await this._rpc('remove_unused_device', { p_device_id: deviceId });
  }

  async revokeDevice(actorDeviceId, targetDeviceId) {
    const data = await this._rpc('revoke_device', {
      p_actor_device_id: actorDeviceId,
      p_target_device_id: targetDeviceId,
    });
    return mapDevice(data);
  }

  async createPairingRequest(input) {
    const data = await this._rpc('create_pairing_request', {
      p_request_id: input.requestId,
      p_device_id: input.deviceId,
      p_device_name: input.deviceName,
      p_platform: input.platform,
      p_device_public_key_jwk: input.devicePublicKeyJwk,
      p_ephemeral_public_key_jwk: input.ephemeralPublicKeyJwk,
      p_token_hash: input.tokenHash,
      p_expires_at: new Date(input.expiresAt).toISOString(),
    });
    return mapPairingRequest(data);
  }

  async getPairingRequest(requestId) {
    const { data, error } = await this.client
      .from('pairing_requests')
      .select('*')
      .eq('id', requestId)
      .eq('user_id', this.userId)
      .maybeSingle();
    if (error) throw new Error(error.message || 'Unable to read pairing request.');
    return mapPairingRequest(data);
  }

  async approvePairingRequest({ requestId, trustedDeviceId, envelope }) {
    const data = await this._rpc('approve_pairing_request', {
      p_request_id: requestId,
      p_trusted_device_id: trustedDeviceId,
      p_envelope_id: envelope.id,
      p_ephemeral_public_key_jwk: envelope.ephemeralPublicKeyJwk,
      p_salt: envelope.salt,
      p_iv: envelope.iv,
      p_ciphertext: envelope.ciphertext,
      p_key_epoch: envelope.keyEpoch,
    });
    return mapEnvelope(data);
  }

  async listPendingKeyEnvelopes(deviceId) {
    const data = await this._rpc('list_pending_key_envelopes', {
      p_device_id: deviceId,
    });
    return (data || []).map(mapEnvelope);
  }

  async confirmDeviceEnrollment({ deviceId, envelopeId }) {
    const data = await this._rpc('confirm_device_enrollment', {
      p_device_id: deviceId,
      p_envelope_id: envelopeId,
    });
    return mapDevice(data);
  }

  async syncPush({ deviceId, revision }) {
    const data = await this._rpc('sync_push', {
      p_device_id: deviceId,
      p_revision_id: revision.id,
      p_record_id: revision.recordId,
      p_parent_revision_id: revision.parentRevisionId || null,
      p_key_epoch: revision.keyEpoch,
      p_ciphertext: revision.ciphertext,
      p_iv: revision.iv,
      p_client_created_at: revision.clientCreatedAt || new Date().toISOString(),
    });
    return data;
  }

  async syncPull({ deviceId, afterSeq = 0, limit = 200 }) {
    const data = await this._rpc('sync_pull', {
      p_device_id: deviceId,
      p_after_seq: afterSeq,
      p_limit: limit,
    });
    const rows = Array.isArray(data) ? data : data?.revisions || [];
    // The SQL function returns a row set (no epoch column). Read the account's
    // current epoch through the read-own RLS policy so the engine can detect a
    // newer key epoch even when there are no rows to pull yet.
    let keyEpoch = Array.isArray(data) ? undefined : data?.keyEpoch;
    if (keyEpoch === undefined || keyEpoch === null) {
      const account = await this.getAccountKey();
      keyEpoch = account ? account.keyEpoch : undefined;
    }
    return {
      keyEpoch,
      revisions: rows.map((row) => ({
        id: row.id,
        recordId: row.record_id,
        parentRevisionId: row.parent_revision_id || null,
        deviceId: row.device_id,
        keyEpoch: row.key_epoch,
        ciphertext: row.ciphertext,
        iv: row.iv,
        seq: Number(row.seq),
        clientCreatedAt: row.client_created_at,
      })),
    };
  }

  async subscribeRevisions(deviceId, callback) {
    return this._subscribe(`qp-rev-${this.userId}-${deviceId.slice(0, 8)}`, {
      event: 'INSERT',
      schema: 'public',
      table: 'diary_revisions',
      filter: `user_id=eq.${this.userId}`,
    }, callback);
  }

  async subscribeKeyEnvelopes(deviceId, callback) {
    return this._subscribe(`qp-env-${this.userId}-${deviceId.slice(0, 8)}`, {
      event: 'INSERT',
      schema: 'public',
      table: 'key_envelopes',
      filter: `user_id=eq.${this.userId}`,
    }, callback);
  }

  _subscribe(channelName, config, callback) {
    const channel = this.client
      .channel(channelName)
      .on('postgres_changes', config, () => {
        try {
          callback();
        } catch {
          // Listener errors must not break the realtime socket.
        }
      })
      .subscribe();
    return () => {
      try {
        this.client.removeChannel(channel);
      } catch {
        // no-op
      }
    };
  }
}
