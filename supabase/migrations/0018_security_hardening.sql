-- Security hardening migration (2026-11-29 audit)
-- 1. Lock down profiles.household_id & profiles.role against direct client tampering.
--    Membership changes go through security-definer onboarding RPCs.
-- 2. Scope recipe_media to households so seed recipes cannot be vandalized cross-tenant.
-- 3. Tighten ai_chat_messages INSERT to verify ownership of conversation_id.
-- 4. Enforce MIME types, size limits, and storage_path hygiene on progress_photos.
-- 5. Tighten UPDATE with check on households & recipes, and add owner invite-code rotation RPC.

-- ── 1. Profiles membership & role guard ───────────────────────────────────────
create or replace function guard_profile_membership()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_bypass boolean := coalesce(current_setting('app.allow_profile_membership_change', true), '') = '1';
begin
  -- Internal trusted RPCs, service_role, and migration/admin roles may mutate membership.
  -- NB: this function is SECURITY DEFINER, so current_user is the function owner
  -- (postgres), which would make this check always true. session_user is the
  -- original login role: 'authenticator' for PostgREST clients, 'postgres' only
  -- in the SQL editor / a direct admin session.
  if v_bypass
     or coalesce(auth.role(), '') = 'service_role'
     or session_user in ('postgres', 'supabase_admin')
  then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.household_id is not null or new.role <> 'member' then
      raise exception 'Household membership must be set through onboarding'
        using errcode = '42501';
    end if;
    return new;
  end if;

  if tg_op = 'UPDATE' then
    if new.household_id is distinct from old.household_id
       or new.role is distinct from old.role then
      raise exception 'Cannot modify household membership or role directly'
        using errcode = '42501';
    end if;
    return new;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_guard_profile_membership on profiles;
create trigger trg_guard_profile_membership
  before insert or update on profiles
  for each row execute function guard_profile_membership();

-- Create a new household and bind the signed-in user as owner atomically.
create or replace function create_household_for_me(p_name text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_clean text := trim(coalesce(p_name, ''));
  v_existing uuid;
  v_hh_id uuid;
begin
  if v_uid is null then
    raise exception 'Not signed in' using errcode = '42501';
  end if;

  if length(v_clean) < 2 or length(v_clean) > 60 then
    raise exception 'Household name must be between 2 and 60 characters' using errcode = '22023';
  end if;

  select household_id into v_existing
  from profiles
  where id = v_uid
  for update;

  if not found then
    raise exception 'Complete your profile first' using errcode = 'P0002';
  end if;

  if v_existing is not null then
    raise exception 'You already belong to a household' using errcode = '42501';
  end if;

  -- Let the 0007 column default generate the 10-char / ~60-bit invite code.
  -- Do not generate an 8-hex-char (32-bit) code here.
  insert into households (name, created_by)
  values (v_clean, v_uid)
  returning id into v_hh_id;

  perform set_config('app.allow_profile_membership_change', '1', true);

  update profiles
  set household_id = v_hh_id, role = 'owner'
  where id = v_uid;

  return v_hh_id;
end;
$$;

revoke execute on function create_household_for_me(text) from anon, public;
grant execute on function create_household_for_me(text) to authenticated;

-- Join an existing household by invite code atomically; returns null on invalid code.
create or replace function join_household_by_code(p_code text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_existing uuid;
  v_hh_id uuid;
begin
  if v_uid is null then
    raise exception 'Not signed in' using errcode = '42501';
  end if;

  select household_id into v_existing
  from profiles
  where id = v_uid
  for update;

  if not found then
    raise exception 'Complete your profile first' using errcode = 'P0002';
  end if;

  if v_existing is not null then
    raise exception 'You already belong to a household' using errcode = '42501';
  end if;

  select id into v_hh_id
  from households
  where invite_code = upper(trim(coalesce(p_code, '')));

  if v_hh_id is null then
    return null;
  end if;

  perform set_config('app.allow_profile_membership_change', '1', true);

  update profiles
  set household_id = v_hh_id, role = 'member'
  where id = v_uid;

  return v_hh_id;
end;
$$;

revoke execute on function join_household_by_code(text) from anon, public;
grant execute on function join_household_by_code(text) to authenticated;

-- Remove direct invite-code lookup RPC now that join_household_by_code handles lookup + join atomically.
revoke execute on function household_id_for_invite_code(text) from anon, public, authenticated;

-- Owner-only invite code rotation for compromised/shared join codes.
create or replace function rotate_household_invite_code()
returns text
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_uid uuid := auth.uid();
  v_hh_id uuid;
  v_role household_role;
  -- Same 10-char / ~60-bit generation as the 0007 column default.
  v_code text := upper(substr(replace(replace(encode(gen_random_bytes(8), 'base64'), '+', ''), '/', ''), 1, 10));
begin
  if v_uid is null then
    raise exception 'Not signed in' using errcode = '42501';
  end if;

  select household_id, role into v_hh_id, v_role
  from profiles
  where id = v_uid;

  if v_hh_id is null or v_role <> 'owner' then
    raise exception 'Only household owners can rotate the invite code' using errcode = '42501';
  end if;

  update households
  set invite_code = v_code
  where id = v_hh_id;

  return v_code;
end;
$$;

revoke execute on function rotate_household_invite_code() from anon, public;
grant execute on function rotate_household_invite_code() to authenticated;

-- ── 2. Recipe media household isolation ───────────────────────────────────────
alter table recipe_media
  add column if not exists household_id uuid references households(id) on delete cascade default current_household_id(),
  add column if not exists created_by uuid references auth.users(id) default auth.uid();

create index if not exists recipe_media_household_idx on recipe_media (household_id, recipe_id);

update recipe_media m
set household_id = r.household_id
from recipes r
where m.recipe_id = r.id
  and m.household_id is null
  and r.household_id is not null;

drop policy if exists "read recipe media" on recipe_media;
drop policy if exists "tag recipe media" on recipe_media;
drop policy if exists "untag recipe media" on recipe_media;

create policy "read recipe media" on recipe_media
  for select to authenticated
  using (
    (household_id is null or is_household_member(household_id))
    and exists (
      select 1 from recipes r
      where r.id = recipe_id
        and (r.household_id is null or is_household_member(r.household_id))
    )
  );

create policy "tag recipe media" on recipe_media
  for insert to authenticated
  with check (
    household_id is not null
    and household_id = current_household_id()
    and exists (
      select 1 from recipes r
      where r.id = recipe_id
        and (r.household_id is null or r.household_id = current_household_id())
    )
  );

create policy "untag recipe media" on recipe_media
  for delete to authenticated
  using (
    household_id is not null
    and is_household_member(household_id)
  );

-- ── 3. Chat messages conversation ownership ───────────────────────────────────
drop policy if exists "own chat messages insert" on ai_chat_messages;
create policy "own chat messages insert" on ai_chat_messages
  for insert to authenticated
  with check (
    user_id = auth.uid()
    and (
      conversation_id is null
      or exists (
        select 1 from ai_chat_conversations c
        where c.id = conversation_id and c.user_id = auth.uid()
      )
    )
  );

-- ── 4. Progress photos bucket & path constraints ──────────────────────────────
update storage.buckets
set file_size_limit = 10485760,
    allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']
where id = 'progress-photos';

drop policy if exists "own progress photos" on progress_photos;
create policy "own progress photos" on progress_photos
  for all to authenticated
  using (member_id = auth.uid())
  with check (
    member_id = auth.uid()
    and storage_path like (auth.uid()::text || '/%')
    and storage_path !~ '\.\.'
  );

-- ── 5. Tighten UPDATE with check on households & recipes ──────────────────────
drop policy if exists "update own household" on households;
create policy "update own household" on households
  for update to authenticated
  using (created_by = auth.uid() and is_household_member(id))
  with check (created_by = auth.uid() and is_household_member(id));

drop policy if exists "update own recipes" on recipes;
create policy "update own recipes" on recipes
  for update to authenticated
  using (owner_id = auth.uid())
  with check (owner_id = auth.uid() and household_id = current_household_id());
