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
