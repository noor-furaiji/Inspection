-- AutoMatch inspection — AI photo fill + learning + text sends
-- Run once in Supabase → SQL Editor (after setup.sql)

-- every AI reading: what the AI said, what the admin corrected, optional note
create table if not exists public.ai_runs (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  report_id uuid references public.reports(id) on delete set null,
  ai jsonb,
  unsure jsonb,
  final jsonb,
  diff jsonb,
  note text
);

-- the admin's standing rules for the AI (one row)
create table if not exists public.ai_rules (
  id int primary key default 1 check (id = 1),
  rules text not null default '',
  updated_at timestamptz not null default now()
);
insert into public.ai_rules (id) values (1) on conflict do nothing;

alter table public.ai_runs enable row level security;
alter table public.ai_rules enable row level security;
drop policy if exists "admin ai runs" on public.ai_runs;
drop policy if exists "admin ai rules" on public.ai_rules;
create policy "admin ai runs" on public.ai_runs for all to authenticated using (public.is_admin()) with check (public.is_admin());
create policy "admin ai rules" on public.ai_rules for all to authenticated using (public.is_admin()) with check (public.is_admin());
grant select, insert, update, delete on public.ai_runs, public.ai_rules to authenticated;

-- how each report was sent: 'pdf' or 'text'
alter table public.sends add column if not exists manager text;
alter table public.sends add column if not exists channel text;
