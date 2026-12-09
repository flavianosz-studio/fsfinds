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
