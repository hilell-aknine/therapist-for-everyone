-- Separate products (Hillel 2026-12-02): practice-only and workshops-only access,
-- alongside the full master package (which stays profiles.role = 'paid_customer').
--
-- The full package is NOT advertised as split. These rows are created only by an admin
-- (or, later, by a payment webhook) for a specific person who bought that slice.
--
-- products:
--   practice  -> the filmed practitioner technique demos (get-master-lessons "techniques")
--   workshops -> the two bonus workshops (master modules flagged isBonus)
--
-- Reads: a user sees only their own rows. Writes: service role only (no INSERT/UPDATE
-- policy for authenticated), so nobody can grant themselves a product.

create table if not exists public.product_access (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  product     text not null check (product in ('practice','workshops')),
  source      text not null default 'admin_manual',   -- admin_manual | cardcom | gift
  note        text,
  granted_at  timestamptz not null default now(),
  expires_at  timestamptz,                             -- null = no expiry
  revoked_at  timestamptz,
  unique (user_id, product)
);

create index if not exists product_access_user_idx on public.product_access (user_id);

alter table public.product_access enable row level security;

drop policy if exists product_access_read_own on public.product_access;
create policy product_access_read_own on public.product_access
  for select to authenticated
  using (user_id = auth.uid());

-- Active products for the caller. The page uses this only to decide which tabs to show;
-- the content itself is still gated server-side in get-master-lessons.
create or replace function public.my_products()
returns text[]
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(array_agg(product order by product), '{}')
    from public.product_access
   where user_id = auth.uid()
     and revoked_at is null
     and (expires_at is null or expires_at > now());
$$;

revoke all on function public.my_products() from public;
grant execute on function public.my_products() to authenticated;

-- Admin grant helper (admin only): select grant_product('<user uuid>', 'practice', 'note', 30);
create or replace function public.grant_product(
  p_user uuid, p_product text, p_note text default null, p_days int default null
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from public.profiles where id = auth.uid() and role = 'admin') then
    raise exception 'admin only';
  end if;
  insert into public.product_access (user_id, product, source, note, expires_at)
  values (p_user, p_product, 'admin_manual', p_note,
          case when p_days is null then null else now() + make_interval(days => p_days) end)
  on conflict (user_id, product) do update
     set revoked_at = null, note = excluded.note, expires_at = excluded.expires_at,
         granted_at = now();
end;
$$;

revoke all on function public.grant_product(uuid, text, text, int) from public;
grant execute on function public.grant_product(uuid, text, text, int) to authenticated;
