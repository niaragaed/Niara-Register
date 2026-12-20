-- Indexer: Alchemy compute units (CU) spent per chain, per UTC day and per
-- method, shared by every replica (indexer/cu-budget.ts).
--
-- Each replica charges its requests in memory and adds them here in batches
-- (every few seconds and at shutdown) through indexer_cu_add, which increments
-- atomically and returns the day's and the month's totals per chain across all
-- replicas. A restart or another replica therefore continues the same day's
-- count, and the daily and monthly budgets are checked against the shared
-- totals. Internal: no access for the public roles.

create table if not exists indexer_cu_usage (
  network text not null,
  day date not null,
  method text not null,
  calls bigint not null default 0,
  cu bigint not null default 0,
  updated_at timestamptz not null default now(),
  primary key (network, day, method)
);

alter table indexer_cu_usage enable row level security;
revoke all on indexer_cu_usage from anon, authenticated;

-- Adds a batch of deltas and returns, for every network, the totals of
-- p_day and of p_day's calendar month (UTC), all replicas included.
-- p_rows: [{"network": "...", "day": "YYYY-MM-DD", "method": "...", "calls": n, "cu": n}, ...]
-- (a delta may belong to the previous day, around midnight). An empty array
-- only reads the totals.
create or replace function indexer_cu_add(p_day date, p_rows jsonb)
returns table (network text, day_cu bigint, month_cu bigint)
language plpgsql
set search_path = public
as $$
#variable_conflict use_column
begin
  insert into indexer_cu_usage as u (network, day, method, calls, cu, updated_at)
  select r.network, r.day, r.method, sum(r.calls), sum(r.cu), now()
  from jsonb_to_recordset(coalesce(p_rows, '[]'::jsonb)) as r(network text, day date, method text, calls bigint, cu bigint)
  where r.network is not null and r.day is not null and r.method is not null
  group by r.network, r.day, r.method
  on conflict on constraint indexer_cu_usage_pkey do update
    set calls = u.calls + excluded.calls,
        cu = u.cu + excluded.cu,
        updated_at = now();

  return query
  select t.network,
         coalesce(sum(t.cu) filter (where t.day = p_day), 0)::bigint,
         coalesce(sum(t.cu), 0)::bigint
  from indexer_cu_usage t
  where t.day >= date_trunc('month', p_day)::date and t.day <= p_day
  group by t.network;
end;
$$;

-- Functions in public are executable by PUBLIC by default: only the service role may call it.
revoke all on function indexer_cu_add(date, jsonb) from public, anon, authenticated;
grant execute on function indexer_cu_add(date, jsonb) to service_role;

-- Check after running:
--   select tablename, rowsecurity from pg_tables where tablename = 'indexer_cu_usage';  -- true
--   select has_function_privilege('anon', 'indexer_cu_add(date,jsonb)', 'execute');     -- false
--   select * from indexer_cu_add(current_date, '[]'::jsonb);                            -- no rows yet
