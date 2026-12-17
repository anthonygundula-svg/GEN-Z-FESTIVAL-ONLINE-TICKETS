create table if not exists public.festival_app_state (
  id text primary key check (id = 'main'),
  state jsonb not null default '{"tickets":[],"accounts":[],"sessions":[]}'::jsonb,
  updated_at timestamptz not null default now(),
  constraint festival_app_state_valid_shape check (
    jsonb_typeof(state) = 'object'
    and jsonb_typeof(state->'tickets') = 'array'
    and jsonb_typeof(state->'accounts') = 'array'
    and jsonb_typeof(state->'sessions') = 'array'
  )
);

alter table public.festival_app_state enable row level security;
revoke all on public.festival_app_state from public, anon, authenticated;
grant select, insert, update on public.festival_app_state to service_role;

insert into public.festival_app_state (id)
values ('main')
on conflict (id) do nothing;
