-- FSFINDS · Supabase setup
-- Run this in Supabase → SQL Editor.

-- 1) Saved finds and sellers for members
create table if not exists public.favorites (
  user_id uuid primary key references auth.users(id) on delete cascade,
  items text[] not null default '{}',
  sellers text[] not null default '{}',
  updated_at timestamptz not null default now()
);

alter table public.favorites enable row level security;

create policy "Members read their favorites"
  on public.favorites for select using (auth.uid() = user_id);
create policy "Members insert their favorites"
  on public.favorites for insert with check (auth.uid() = user_id);
create policy "Members update their favorites"
  on public.favorites for update using (auth.uid() = user_id);

-- 2) Give your admin account access to the admin panel
--    Create the user first in Authentication → Users → Add user,
--    then replace the email below and run:
update auth.users
set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"role":"admin"}'::jsonb
where email = 'YOUR-ADMIN-EMAIL@example.com';

-- 3) Member profiles (listed in the admin panel)
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  country text,
  cc text,
  created_at timestamptz not null default now(),
  last_seen timestamptz
);
alter table public.profiles enable row level security;

create policy "Members upsert own profile" on public.profiles
  for insert with check (auth.uid() = id);
create policy "Members update own profile" on public.profiles
  for update using (auth.uid() = id);
create policy "Members read own profile" on public.profiles
  for select using (auth.uid() = id);
create policy "Admins read all profiles" on public.profiles
  for select using ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
create policy "Admins read all favorites" on public.favorites
  for select using ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');

-- Create a profile automatically for every new sign-up
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email, created_at) values (new.id, new.email, now())
  on conflict (id) do nothing;
  return new;
end; $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute procedure public.handle_new_user();

-- Backfill existing users
insert into public.profiles (id, email, created_at)
select id, email, created_at from auth.users on conflict (id) do nothing;

-- 4) QC photos (files live in GitHub, this table indexes them)
create table if not exists public.qc_photos (
  id bigint generated always as identity primary key,
  platform text not null,
  item_id text not null,
  url text not null,
  kind text not null default 'image',
  batch bigint not null default 0,
  source text not null default 'fsfinds',
  status text not null default 'approved',
  submitted_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists qc_photos_item on public.qc_photos (platform, item_id);
alter table public.qc_photos enable row level security;
create policy "Anyone reads approved QC" on public.qc_photos
  for select using (status = 'approved' or (auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
create policy "Admins update QC" on public.qc_photos
  for update using ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
create policy "Admins delete QC" on public.qc_photos
  for delete using ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');

-- 5) QC searches (what people look for)
create table if not exists public.qc_searches (
  platform text not null,
  item_id text not null,
  searches int not null default 1,
  found boolean not null default false,
  last_at timestamptz not null default now(),
  primary key (platform, item_id)
);
alter table public.qc_searches enable row level security;
create policy "Admins read searches" on public.qc_searches
  for select using ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');

create or replace function public.log_qc_search(p text, i text, f boolean)
returns void language sql security definer set search_path = public as $$
  insert into qc_searches (platform, item_id, found) values (left(p, 20), left(i, 40), f)
  on conflict (platform, item_id) do update
    set searches = qc_searches.searches + 1, found = excluded.found, last_at = now();
$$;
grant execute on function public.log_qc_search(text, text, boolean) to anon, authenticated;

-- 6) Analytics events (visits, clicks, countries)
create table if not exists public.events (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  type text not null,
  vid text,
  cc text,
  country text,
  dev text,
  ref text,
  data jsonb not null default '{}'::jsonb
);
create index if not exists events_created on public.events (created_at);
alter table public.events enable row level security;
create policy "Anyone logs events" on public.events
  for insert with check (char_length(type) <= 30 and coalesce(char_length(vid),0) <= 20 and pg_column_size(data) < 2000);
create policy "Admins read events" on public.events
  for select using ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');

-- 7) Cache for live QC from partner APIs (Doppel)
create table if not exists public.qc_cache (
  platform text not null,
  item_id text not null,
  data jsonb not null default '{}'::jsonb,
  fetched_at timestamptz not null default now(),
  primary key (platform, item_id)
);
alter table public.qc_cache enable row level security;
-- no policies: only the server function (service role) reads and writes it
