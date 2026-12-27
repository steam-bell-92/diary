-- The Quiet Pages — encrypted multi-device sync schema
-- Apply with: supabase db push   (or paste into the Supabase SQL editor)
--
-- Security model:
--   * Every table is owned through auth.uid(); callers never supply a user id.
--   * All cloud writes go through SECURITY DEFINER RPCs that verify ownership
--     and (where required) an active registered device.
--   * Cloud rows contain only ciphertext, IVs, public keys and minimal sync
--     identifiers/revisions. No diary plaintext, titles, dates, passcodes,
--     recovery keys or master keys are stored here.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table if not exists public.diary_accounts (
  user_id uuid primary key references auth.users(id) on delete cascade,
  key_epoch integer not null default 0 check (key_epoch >= 0),
  recovery_envelope jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.devices (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  platform text not null default 'web' check (char_length(platform) between 1 and 40),
  public_key_jwk jsonb not null,
  key_epoch integer not null default 0 check (key_epoch >= 0),
  status text not null default 'pending' check (status in ('pending', 'active', 'revoked')),
  registered_at timestamptz not null default now(),
  last_sync_at timestamptz,
  revoked_at timestamptz
);

create index if not exists devices_user_id_idx on public.devices (user_id);
create index if not exists devices_user_status_idx on public.devices (user_id, status);

create table if not exists public.pairing_requests (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  device_id uuid not null references public.devices(id) on delete cascade,
  device_name text not null check (char_length(device_name) between 1 and 80),
  platform text not null default 'web',
  device_public_key_jwk jsonb not null,
  ephemeral_public_key_jwk jsonb not null,
  token_hash text not null check (char_length(token_hash) >= 32),
  key_epoch integer not null default 0,
  expires_at timestamptz not null,
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'cancelled', 'expired')),
  created_at timestamptz not null default now(),
  consumed_at timestamptz,
  approved_by_device_id uuid references public.devices(id)
);

create index if not exists pairing_requests_user_device_idx
  on public.pairing_requests (user_id, device_id, status);

create table if not exists public.key_envelopes (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  request_id uuid not null references public.pairing_requests(id) on delete cascade,
  target_device_id uuid not null references public.devices(id) on delete cascade,
  source_device_id uuid not null references public.devices(id) on delete cascade,
  ephemeral_public_key_jwk jsonb not null,
  salt text not null,
  iv text not null,
  ciphertext text not null,
  key_epoch integer not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  revoked_at timestamptz
);

create index if not exists key_envelopes_target_idx
  on public.key_envelopes (user_id, target_device_id, consumed_at);

create table if not exists public.diary_revisions (
  seq bigint generated always as identity unique not null,
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  record_id text not null check (char_length(record_id) between 1 and 120),
  parent_revision_id uuid,
  device_id uuid not null references public.devices(id) on delete cascade,
  key_epoch integer not null default 0,
  ciphertext text not null check (char_length(ciphertext) <= 4194304),
  iv text not null check (char_length(iv) between 1 and 128),
  client_created_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (user_id, id),
  foreign key (user_id, parent_revision_id)
    references public.diary_revisions (user_id, id)
    deferrable initially deferred
);

create index if not exists diary_revisions_pull_idx
  on public.diary_revisions (user_id, key_epoch, seq);
create index if not exists diary_revisions_record_idx
  on public.diary_revisions (user_id, record_id, seq);

-- ---------------------------------------------------------------------------
-- Row Level Security: read-only own ciphertext; all writes through RPCs
-- ---------------------------------------------------------------------------

alter table public.diary_accounts enable row level security;
alter table public.devices enable row level security;
alter table public.pairing_requests enable row level security;
alter table public.key_envelopes enable row level security;
alter table public.diary_revisions enable row level security;

drop policy if exists "read_own_diary_account" on public.diary_accounts;
create policy "read_own_diary_account" on public.diary_accounts
  for select to authenticated using (user_id = auth.uid());

drop policy if exists "read_own_devices" on public.devices;
create policy "read_own_devices" on public.devices
  for select to authenticated using (user_id = auth.uid());

drop policy if exists "read_own_pairing_requests" on public.pairing_requests;
create policy "read_own_pairing_requests" on public.pairing_requests
  for select to authenticated using (user_id = auth.uid());

drop policy if exists "read_own_key_envelopes" on public.key_envelopes;
create policy "read_own_key_envelopes" on public.key_envelopes
  for select to authenticated using (user_id = auth.uid());

drop policy if exists "read_own_revisions" on public.diary_revisions;
create policy "read_own_revisions" on public.diary_revisions
  for select to authenticated using (user_id = auth.uid());

revoke all on public.diary_accounts, public.devices, public.pairing_requests,
  public.key_envelopes, public.diary_revisions from anon;
revoke insert, update, delete on public.diary_accounts, public.devices,
  public.pairing_requests, public.key_envelopes, public.diary_revisions
  from authenticated;
grant select on public.diary_accounts, public.devices,
  public.pairing_requests, public.key_envelopes, public.diary_revisions
  to authenticated;

-- ---------------------------------------------------------------------------
-- Internal validation helpers (not directly executable by API roles)
-- ---------------------------------------------------------------------------

create or replace function public._valid_jwk(p_jwk jsonb)
returns boolean
language sql immutable set search_path = public, pg_temp
as $$
  select coalesce(
    p_jwk is not null
    and jsonb_typeof(p_jwk) = 'object'
    and p_jwk->>'kty' = 'EC'
    and p_jwk->>'crv' = 'P-256'
    and length(coalesce(p_jwk->>'x', '')) > 10
    and length(coalesce(p_jwk->>'y', '')) > 10
    and not (p_jwk ? 'd'),
    false
  );
$$;

create or replace function public._valid_recovery_envelope(p_env jsonb)
returns boolean
language sql immutable set search_path = public, pg_temp
as $$
  select coalesce(
    p_env is not null
    and jsonb_typeof(p_env) = 'object'
    and length(coalesce(p_env->>'wrappedKey', '')) > 10
    and length(coalesce(p_env->>'iv', '')) > 5
    and length(coalesce(p_env->>'salt', '')) > 5
    and (p_env->>'iterations') ~ '^[0-9]+$'
    and (p_env->>'iterations')::int >= 10000
    and (p_env->>'iterations')::int <= 5000000,
    false
  );
$$;

create or replace function public._require_active_device(p_device_id uuid)
returns public.devices
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_device public.devices;
begin
  if auth.uid() is null then
    raise exception 'Not authenticated';
  end if;
  select * into v_device
  from public.devices
  where id = p_device_id and user_id = auth.uid();
  if not found then
    raise exception 'Device is not registered to this account.';
  end if;
  if v_device.status = 'revoked' then
    raise exception 'Device has been revoked.';
  end if;
  if v_device.status <> 'active' then
    raise exception 'Device is not active.';
  end if;
  return v_device;
end;
$$;

-- ---------------------------------------------------------------------------
-- Account & device RPCs
-- ---------------------------------------------------------------------------

create or replace function public.register_device(
  p_device_id uuid,
  p_name text,
  p_platform text,
  p_public_key_jwk jsonb
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_device public.devices;
  v_epoch integer;
begin
  if v_uid is null then raise exception 'Not authenticated'; end if;
  if p_device_id is null then raise exception 'Device id is required.'; end if;
  if not public._valid_jwk(p_public_key_jwk) then
    raise exception 'Invalid device public key.';
  end if;

  select * into v_device from public.devices where id = p_device_id for update;
  if found then
    if v_device.user_id <> v_uid then
      raise exception 'Device id belongs to another account.';
    end if;
    if v_device.status = 'revoked' then
      raise exception 'Device has been revoked.';
    end if;
    if v_device.public_key_jwk <> p_public_key_jwk then
      raise exception 'Device public key does not match its registration.';
    end if;
    if v_device.status = 'pending' then
      -- A pending pairing device can explicitly switch to recovery-key
      -- enrollment; possessing a Google session still never decrypts the diary.
      update public.devices
      set name = left(coalesce(nullif(trim(p_name), ''), v_device.name), 80),
          platform = coalesce(nullif(trim(p_platform), ''), v_device.platform),
          status = 'active',
          key_epoch = coalesce(
            (select key_epoch from public.diary_accounts where user_id = v_uid), 0
          ),
          last_sync_at = now()
      where id = p_device_id
      returning * into v_device;
    else
      -- An active device keeps its recorded key epoch: re-registering must not
      -- promote a stale device to the account's current epoch without fresh
      -- pairing or recovery-key enrollment.
      update public.devices
      set name = left(coalesce(nullif(trim(p_name), ''), v_device.name), 80),
          platform = coalesce(nullif(trim(p_platform), ''), v_device.platform)
      where id = p_device_id
      returning * into v_device;
    end if;
    return jsonb_build_object('id', v_device.id, 'status', v_device.status);
  end if;

  select key_epoch into v_epoch from public.diary_accounts where user_id = v_uid;
  v_epoch := coalesce(v_epoch, 0);

  insert into public.devices
    (id, user_id, name, platform, public_key_jwk, key_epoch, status, last_sync_at)
  values
    (p_device_id, v_uid,
     left(coalesce(nullif(trim(p_name), ''), 'Browser device'), 80),
     coalesce(nullif(trim(p_platform), ''), 'web'),
     p_public_key_jwk, v_epoch, 'active', now())
  returning * into v_device;

  return jsonb_build_object('id', v_device.id, 'status', v_device.status);
end;
$$;

create or replace function public.publish_recovery_envelope(
  p_device_id uuid,
  p_key_epoch integer,
  p_recovery_envelope jsonb,
  p_allow_create boolean default false
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_device public.devices;
  v_account public.diary_accounts;
begin
  v_device := public._require_active_device(p_device_id);
  if not public._valid_recovery_envelope(p_recovery_envelope) then
    raise exception 'Recovery envelope is invalid.';
  end if;

  select * into v_account from public.diary_accounts
  where user_id = v_uid for update;

  if not found then
    if not coalesce(p_allow_create, false) then
      raise exception 'Cloud diary account is not initialized.';
    end if;
    insert into public.diary_accounts
      (user_id, key_epoch, recovery_envelope)
    values (v_uid, 0, p_recovery_envelope)
    returning * into v_account;
  else
    if v_device.key_epoch <> v_account.key_epoch then
      raise exception 'Device key epoch is stale; this device must re-enroll or rotate.';
    end if;
    if coalesce(p_key_epoch, -1) <> v_account.key_epoch then
      raise exception 'Key epoch does not match the current cloud account.';
    end if;
    update public.diary_accounts
    set recovery_envelope = p_recovery_envelope,
        updated_at = now()
    where user_id = v_uid
    returning * into v_account;
  end if;

  return jsonb_build_object(
    'keyEpoch', v_account.key_epoch,
    'updatedAt', v_account.updated_at
  );
end;
$$;

create or replace function public.rotate_account_key(
  p_device_id uuid,
  p_expected_key_epoch integer,
  p_recovery_envelope jsonb
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_device public.devices;
  v_account public.diary_accounts;
  v_next integer;
begin
  v_device := public._require_active_device(p_device_id);
  if not public._valid_recovery_envelope(p_recovery_envelope) then
    raise exception 'Recovery envelope is invalid.';
  end if;

  select * into v_account from public.diary_accounts
  where user_id = v_uid for update;
  if not found then
    raise exception 'Cloud diary account is not initialized.';
  end if;
  if v_device.key_epoch <> v_account.key_epoch then
    raise exception 'Device key epoch is stale; this device must re-enroll or rotate.';
  end if;
  if v_account.key_epoch <> p_expected_key_epoch then
    raise exception 'Cloud key epoch changed on another device. Synchronize first.';
  end if;

  v_next := v_account.key_epoch + 1;
  update public.diary_accounts
  set key_epoch = v_next,
      recovery_envelope = p_recovery_envelope,
      updated_at = now()
  where user_id = v_uid;

  update public.devices
  set key_epoch = v_next
  where id = p_device_id;

  update public.key_envelopes
  set revoked_at = now()
  where user_id = v_uid
    and consumed_at is null
    and revoked_at is null
    and key_epoch <> v_next;

  update public.pairing_requests
  set status = 'cancelled', consumed_at = now()
  where user_id = v_uid and status = 'pending';

  return jsonb_build_object('keyEpoch', v_next);
end;
$$;

create or replace function public.rename_device(
  p_device_id uuid,
  p_name text
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_device public.devices;
  v_name text := left(trim(coalesce(p_name, '')), 80);
begin
  v_device := public._require_active_device(p_device_id);
  if length(v_name) < 1 then
    raise exception 'Device name is required.';
  end if;
  update public.devices set name = v_name
  where id = v_device.id and user_id = auth.uid()
  returning * into v_device;
  return to_jsonb(v_device);
end;
$$;

create or replace function public.remove_unused_device(
  p_device_id uuid
) returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_device public.devices;
begin
  if auth.uid() is null then raise exception 'Not authenticated'; end if;
  select * into v_device from public.devices
  where id = p_device_id and user_id = auth.uid()
  for update;
  if not found then
    raise exception 'Device is not registered to this account.';
  end if;
  -- Only previously revoked devices can be pruned, so an active browser
  -- cannot silently delete its own registration; use Sign out instead.
  if v_device.status <> 'revoked' then
    raise exception 'Only revoked devices can be removed.';
  end if;
  if exists (
    select 1 from public.diary_revisions
    where device_id = v_device.id
  ) then
    raise exception 'Device has synchronized revisions and cannot be removed.';
  end if;
  if exists (
    select 1 from public.key_envelopes
    where source_device_id = v_device.id or target_device_id = v_device.id
  ) then
    raise exception 'Device has cryptographic history and cannot be removed.';
  end if;
  delete from public.devices
  where id = v_device.id and user_id = auth.uid();
end;
$$;

create or replace function public.revoke_device(
  p_actor_device_id uuid,
  p_target_device_id uuid
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_actor public.devices;
  v_target public.devices;
begin
  v_actor := public._require_active_device(p_actor_device_id);
  if v_actor.id = p_target_device_id then
    raise exception 'Use Sign out to disconnect this device.';
  end if;
  select * into v_target from public.devices
  where id = p_target_device_id and user_id = v_uid for update;
  if not found then
    raise exception 'Device was not found.';
  end if;
  if v_target.status <> 'revoked' then
    update public.devices
    set status = 'revoked', revoked_at = now()
    where id = v_target.id
    returning * into v_target;
  end if;

  update public.key_envelopes
  set revoked_at = now()
  where user_id = v_uid
    and target_device_id = v_target.id
    and consumed_at is null
    and revoked_at is null;

  update public.pairing_requests
  set status = 'cancelled', consumed_at = now()
  where user_id = v_uid
    and device_id = v_target.id
    and status = 'pending';

  return to_jsonb(v_target);
end;
$$;

-- ---------------------------------------------------------------------------
-- Pairing & key-transfer RPCs
-- ---------------------------------------------------------------------------

create or replace function public.create_pairing_request(
  p_request_id uuid,
  p_device_id uuid,
  p_device_name text,
  p_platform text,
  p_device_public_key_jwk jsonb,
  p_ephemeral_public_key_jwk jsonb,
  p_token_hash text,
  p_expires_at timestamptz
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_device public.devices;
  v_request public.pairing_requests;
  v_epoch integer;
begin
  if v_uid is null then raise exception 'Not authenticated'; end if;
  if p_request_id is null or p_device_id is null then
    raise exception 'Pairing request id and device id are required.';
  end if;
  if not public._valid_jwk(p_device_public_key_jwk)
     or not public._valid_jwk(p_ephemeral_public_key_jwk) then
    raise exception 'Invalid pairing public key.';
  end if;
  if length(coalesce(p_token_hash, '')) < 32 then
    raise exception 'Invalid pairing token hash.';
  end if;
  if p_expires_at <= now() or p_expires_at > now() + interval '15 minutes' then
    raise exception 'Pairing request expiry must be within 15 minutes.';
  end if;

  select * into v_device from public.devices where id = p_device_id for update;
  if found then
    if v_device.user_id <> v_uid then
      raise exception 'Device id belongs to another account.';
    end if;
    if v_device.status = 'active' then
      raise exception 'This device is already authorized.';
    end if;
    if v_device.status = 'revoked' then
      raise exception 'This device has been revoked.';
    end if;

    -- Generate a fresh QR invalidates earlier pending requests/envelopes.
    update public.pairing_requests
    set status = 'cancelled', consumed_at = now()
    where user_id = v_uid and device_id = p_device_id and status = 'pending';
    update public.key_envelopes
    set revoked_at = now()
    where user_id = v_uid and target_device_id = p_device_id
      and consumed_at is null and revoked_at is null;
  else
    select key_epoch into v_epoch from public.diary_accounts where user_id = v_uid;
    insert into public.devices
      (id, user_id, name, platform, public_key_jwk, key_epoch, status)
    values
      (p_device_id, v_uid,
       left(coalesce(nullif(trim(p_device_name), ''), 'New device'), 80),
       coalesce(nullif(trim(p_platform), ''), 'web'),
       p_device_public_key_jwk, coalesce(v_epoch, 0), 'pending')
    returning * into v_device;
  end if;

  select key_epoch into v_epoch from public.diary_accounts where user_id = v_uid;
  v_epoch := coalesce(v_epoch, 0);

  insert into public.pairing_requests
    (id, user_id, device_id, device_name, platform, device_public_key_jwk,
     ephemeral_public_key_jwk, token_hash, key_epoch, expires_at, status)
  values
    (p_request_id, v_uid, p_device_id,
     left(coalesce(nullif(trim(p_device_name), ''), 'New device'), 80),
     coalesce(nullif(trim(p_platform), ''), 'web'),
     p_device_public_key_jwk, p_ephemeral_public_key_jwk,
     p_token_hash, v_epoch, p_expires_at, 'pending')
  returning * into v_request;

  return to_jsonb(v_request);
end;
$$;

create or replace function public.approve_pairing_request(
  p_request_id uuid,
  p_trusted_device_id uuid,
  p_envelope_id uuid,
  p_ephemeral_public_key_jwk jsonb,
  p_salt text,
  p_iv text,
  p_ciphertext text,
  p_key_epoch integer
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_trusted public.devices;
  v_request public.pairing_requests;
  v_target public.devices;
  v_account public.diary_accounts;
  v_envelope public.key_envelopes;
begin
  v_trusted := public._require_active_device(p_trusted_device_id);
  if p_envelope_id is null then raise exception 'Envelope id is required.'; end if;
  if not public._valid_jwk(p_ephemeral_public_key_jwk) then
    raise exception 'Invalid envelope public key.';
  end if;
  if length(coalesce(p_ciphertext, '')) < 20
     or length(coalesce(p_iv, '')) < 8
     or length(coalesce(p_salt, '')) < 8 then
    raise exception 'Key envelope is incomplete.';
  end if;

  select * into v_request from public.pairing_requests
  where id = p_request_id and user_id = v_uid for update;
  if not found then raise exception 'Pairing request was not found.'; end if;
  if v_request.status <> 'pending' or v_request.consumed_at is not null then
    raise exception 'Pairing request has already been used or cancelled.';
  end if;
  if v_request.expires_at <= now() then
    update public.pairing_requests
    set status = 'expired', consumed_at = now()
    where id = v_request.id;
    raise exception 'Pairing request has expired.';
  end if;

  select * into v_account from public.diary_accounts
  where user_id = v_uid for update;
  if not found then
    raise exception 'Cloud diary account is not initialized.';
  end if;
  if v_trusted.key_epoch <> v_account.key_epoch then
    raise exception 'Trusted device key epoch is stale; synchronize or re-enroll first.';
  end if;
  if v_account.key_epoch <> p_key_epoch
     or v_request.key_epoch <> v_account.key_epoch then
    raise exception 'Pairing request key epoch does not match the account.';
  end if;

  select * into v_target from public.devices
  where id = v_request.device_id and user_id = v_uid for update;
  if not found or v_target.status <> 'pending' then
    raise exception 'Target device is not waiting for pairing.';
  end if;

  if exists (select 1 from public.key_envelopes where id = p_envelope_id) then
    raise exception 'Key envelope already exists.';
  end if;

  insert into public.key_envelopes
    (id, user_id, request_id, target_device_id, source_device_id,
     ephemeral_public_key_jwk, salt, iv, ciphertext, key_epoch, expires_at)
  values
    (p_envelope_id, v_uid, v_request.id, v_target.id, v_trusted.id,
     p_ephemeral_public_key_jwk, p_salt, p_iv, p_ciphertext, p_key_epoch,
     now() + interval '10 minutes')
  returning * into v_envelope;

  update public.pairing_requests
  set status = 'approved',
      consumed_at = now(),
      approved_by_device_id = v_trusted.id
  where id = v_request.id;

  return to_jsonb(v_envelope);
end;
$$;

create or replace function public.list_pending_key_envelopes(
  p_device_id uuid
) returns setof public.key_envelopes
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_device public.devices;
begin
  if auth.uid() is null then raise exception 'Not authenticated'; end if;
  select * into v_device from public.devices
  where id = p_device_id and user_id = auth.uid();
  if not found then
    raise exception 'Device is not registered to this account.';
  end if;
  if v_device.status = 'revoked' then
    raise exception 'Device has been revoked.';
  end if;

  return query
  select * from public.key_envelopes
  where user_id = auth.uid()
    and target_device_id = p_device_id
    and consumed_at is null
    and revoked_at is null
    and expires_at > now()
  order by created_at asc;
end;
$$;

create or replace function public.confirm_device_enrollment(
  p_device_id uuid,
  p_envelope_id uuid
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_device public.devices;
  v_envelope public.key_envelopes;
  v_account public.diary_accounts;
begin
  if v_uid is null then raise exception 'Not authenticated'; end if;

  select * into v_device from public.devices
  where id = p_device_id and user_id = v_uid for update;
  if not found then raise exception 'Device is not registered to this account.'; end if;
  if v_device.status = 'revoked' then raise exception 'Device has been revoked.'; end if;
  if v_device.status = 'active' then raise exception 'Device is already active.'; end if;

  select * into v_envelope from public.key_envelopes
  where id = p_envelope_id
    and user_id = v_uid
    and target_device_id = p_device_id
  for update;
  if not found then raise exception 'Key envelope was not found.'; end if;
  if v_envelope.consumed_at is not null or v_envelope.revoked_at is not null then
    raise exception 'Key envelope has already been used or revoked.';
  end if;
  if v_envelope.expires_at <= now() then
    raise exception 'Key envelope has expired. Generate a new pairing code.';
  end if;

  select * into v_account from public.diary_accounts
  where user_id = v_uid for update;
  if not found or v_account.key_epoch <> v_envelope.key_epoch then
    raise exception 'Key envelope epoch is no longer valid.';
  end if;

  update public.key_envelopes
  set consumed_at = now()
  where id = v_envelope.id;

  update public.devices
  set status = 'active',
      key_epoch = v_account.key_epoch,
      last_sync_at = now()
  where id = v_device.id
  returning * into v_device;

  return to_jsonb(v_device);
end;
$$;

-- ---------------------------------------------------------------------------
-- Append-only encrypted revision sync RPCs
-- ---------------------------------------------------------------------------

create or replace function public.sync_push(
  p_device_id uuid,
  p_revision_id uuid,
  p_record_id text,
  p_parent_revision_id uuid,
  p_key_epoch integer,
  p_ciphertext text,
  p_iv text,
  p_client_created_at timestamptz default now()
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_device public.devices;
  v_account public.diary_accounts;
  v_existing public.diary_revisions;
  v_seq bigint;
begin
  v_device := public._require_active_device(p_device_id);
  if p_revision_id is null then raise exception 'Revision id is required.'; end if;
  if length(coalesce(p_record_id, '')) < 1 or length(p_record_id) > 120 then
    raise exception 'Revision record id is invalid.';
  end if;
  if length(coalesce(p_ciphertext, '')) < 20
     or length(coalesce(p_ciphertext, '')) > 4194304
     or length(coalesce(p_iv, '')) < 8 then
    raise exception 'Revision payload is invalid.';
  end if;

  select * into v_account from public.diary_accounts
  where user_id = v_uid for update;
  if not found then
    raise exception 'Cloud diary account is not initialized.';
  end if;
  if v_device.key_epoch <> v_account.key_epoch then
    raise exception 'Device key epoch is stale; this device must re-enroll or rotate.';
  end if;
  if coalesce(p_key_epoch, -1) <> v_account.key_epoch then
    raise exception 'Key epoch is stale; this device must re-enroll or rotate.';
  end if;

  if p_parent_revision_id is not null then
    if not exists (
      select 1 from public.diary_revisions
      where id = p_parent_revision_id
        and user_id = v_uid
        and record_id = p_record_id
    ) then
      raise exception 'Parent revision does not belong to this record.';
    end if;
  end if;

  select * into v_existing from public.diary_revisions where id = p_revision_id;
  if found then
    if v_existing.user_id <> v_uid
       or v_existing.record_id <> p_record_id
       or v_existing.ciphertext <> p_ciphertext
       or v_existing.iv <> p_iv
       or coalesce(v_existing.parent_revision_id, '00000000-0000-0000-0000-000000000000'::uuid)
          <> coalesce(p_parent_revision_id, '00000000-0000-0000-0000-000000000000'::uuid) then
      raise exception 'Revision id was reused with different contents.';
    end if;
    return jsonb_build_object('id', v_existing.id, 'seq', v_existing.seq, 'duplicate', true);
  end if;

  begin
    insert into public.diary_revisions
      (id, user_id, record_id, parent_revision_id, device_id, key_epoch,
       ciphertext, iv, client_created_at)
    values
      (p_revision_id, v_uid, p_record_id, p_parent_revision_id, v_device.id,
       p_key_epoch, p_ciphertext, p_iv, coalesce(p_client_created_at, now()))
    returning seq into v_seq;
  exception when unique_violation then
    select * into v_existing from public.diary_revisions where id = p_revision_id;
    if not found
       or v_existing.user_id <> v_uid
       or v_existing.record_id <> p_record_id
       or v_existing.ciphertext <> p_ciphertext
       or v_existing.iv <> p_iv then
      raise exception 'Revision id was reused with different contents.';
    end if;
    return jsonb_build_object('id', v_existing.id, 'seq', v_existing.seq, 'duplicate', true);
  end;

  update public.devices set last_sync_at = now() where id = v_device.id;

  return jsonb_build_object('id', p_revision_id, 'seq', v_seq, 'duplicate', false);
end;
$$;

create or replace function public.sync_pull(
  p_device_id uuid,
  p_after_seq bigint default 0,
  p_limit integer default 200
) returns table (
  id uuid,
  record_id text,
  parent_revision_id uuid,
  device_id uuid,
  key_epoch integer,
  ciphertext text,
  iv text,
  seq bigint,
  client_created_at timestamptz
)
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_device public.devices;
  v_epoch integer;
  v_limit integer := greatest(1, least(coalesce(p_limit, 200), 500));
begin
  v_device := public._require_active_device(p_device_id);
  select key_epoch into v_epoch from public.diary_accounts where user_id = v_uid;
  if v_epoch is null then
    return;
  end if;

  return query
  select r.id, r.record_id, r.parent_revision_id, r.device_id,
         r.key_epoch, r.ciphertext, r.iv, r.seq, r.client_created_at
  from public.diary_revisions r
  where r.user_id = v_uid
    and r.key_epoch = v_epoch
    and r.seq > coalesce(p_after_seq, 0)
  order by r.seq asc
  limit v_limit;
end;
$$;

-- ---------------------------------------------------------------------------
-- Function permissions: only authenticated users may invoke public RPCs
-- ---------------------------------------------------------------------------

revoke all on function public._valid_jwk(jsonb) from public, anon, authenticated;
revoke all on function public._valid_recovery_envelope(jsonb) from public, anon, authenticated;
revoke all on function public._require_active_device(uuid) from public, anon, authenticated;

do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public.register_device(uuid,text,text,jsonb)',
    'public.publish_recovery_envelope(uuid,integer,jsonb,boolean)',
    'public.rotate_account_key(uuid,integer,jsonb)',
    'public.rename_device(uuid,text)',
    'public.remove_unused_device(uuid)',
    'public.revoke_device(uuid,uuid)',
    'public.create_pairing_request(uuid,uuid,text,text,jsonb,jsonb,text,timestamptz)',
    'public.approve_pairing_request(uuid,uuid,uuid,jsonb,text,text,text,integer)',
    'public.list_pending_key_envelopes(uuid)',
    'public.confirm_device_enrollment(uuid,uuid)',
    'public.sync_push(uuid,uuid,text,uuid,integer,text,text,timestamptz)',
    'public.sync_pull(uuid,bigint,integer)'
  ] loop
    execute format('revoke all on function %s from public, anon', fn);
    execute format('grant execute on function %s to authenticated', fn);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Realtime notifications (INSERT events only; payloads are ciphertext)
-- ---------------------------------------------------------------------------

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public' and tablename = 'diary_revisions'
    ) then
      execute 'alter publication supabase_realtime add table public.diary_revisions';
    end if;
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public' and tablename = 'key_envelopes'
    ) then
      execute 'alter publication supabase_realtime add table public.key_envelopes';
    end if;
  end if;
end $$;
