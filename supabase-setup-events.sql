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
