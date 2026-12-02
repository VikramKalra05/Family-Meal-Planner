-- Family Meal Planner — private per-member repeated meals ("My usuals")
-- Apply manually after 0018_security_hardening.sql.

create table meal_templates (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references profiles(id) on delete cascade,
  household_id uuid not null references households(id) on delete cascade,
  label text not null check (char_length(label) between 1 and 80),
  slot meal_slot not null,
  description text,
  kcal numeric not null check (kcal >= 0 and kcal <= 5000),
  protein_g numeric not null check (protein_g >= 0 and protein_g <= 500),
  carbs_g numeric not null check (carbs_g >= 0 and carbs_g <= 1000),
  fat_g numeric not null check (fat_g >= 0 and fat_g <= 500),
  fiber_g numeric check (fiber_g is null or (fiber_g >= 0 and fiber_g <= 200)),
  times_used integer not null default 0 check (times_used >= 0),
  last_used_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (member_id, label, slot)
);

create index meal_templates_member_slot_idx
  on meal_templates (member_id, slot, last_used_at desc nulls last);

create trigger trg_meal_templates_updated
  before update on meal_templates
  for each row execute function set_updated_at();

alter table meal_templates enable row level security;

-- profiles.id references auth.users.id (0001), so member_id = auth.uid() is the
-- ownership boundary. Owners/members get only their own rows; staff get none.
create policy "read own meal templates" on meal_templates
  for select to authenticated
  using (
    member_id = auth.uid()
    and household_id = current_household_id()
    and (current_profile_row()).role in ('owner', 'member')
  );

create policy "insert own meal templates" on meal_templates
  for insert to authenticated
  with check (
    member_id = auth.uid()
    and household_id = current_household_id()
    and (current_profile_row()).role in ('owner', 'member')
  );

create policy "update own meal templates" on meal_templates
  for update to authenticated
  using (
    member_id = auth.uid()
    and household_id = current_household_id()
    and (current_profile_row()).role in ('owner', 'member')
  )
  with check (
    member_id = auth.uid()
    and household_id = current_household_id()
    and (current_profile_row()).role in ('owner', 'member')
  );

create policy "delete own meal templates" on meal_templates
  for delete to authenticated
  using (
    member_id = auth.uid()
    and household_id = current_household_id()
    and (current_profile_row()).role in ('owner', 'member')
  );
