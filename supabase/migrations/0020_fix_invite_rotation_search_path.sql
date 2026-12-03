-- Fix invite-code rotation on projects where 0018 was already applied.
--
-- 0018 defined rotate_household_invite_code() with `search_path = public`, but
-- Supabase installs pgcrypto (gen_random_bytes) in the `extensions` schema.
-- Every rotation then failed with 42883 and the app silently fell back to a
-- direct households update. Keep this migration safe to re-run.

alter function public.rotate_household_invite_code()
  set search_path = public, extensions;
