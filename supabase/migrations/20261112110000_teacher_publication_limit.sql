-- Configurable per-teacher cap for non-archived publications.
-- Drafts, published items (including expired ones) count as active; archived items do not.

create table if not exists public.portal_settings (
  setting_key text primary key check (setting_key ~ '^[a-z][a-z0-9_]{1,63}$'),
  setting_value integer not null check (setting_value between 1 and 2147483647),
  updated_by uuid references public.profiles(id) on delete set null,
  updated_at timestamptz not null default now()
);

drop trigger if exists portal_settings_set_updated_at on public.portal_settings;
create trigger portal_settings_set_updated_at before update on public.portal_settings
for each row execute function private.set_updated_at();

insert into public.portal_settings (setting_key, setting_value)
values ('teacher_active_publication_limit', 40)
on conflict (setting_key) do nothing;

alter table public.portal_settings enable row level security;
revoke all on table public.portal_settings from anon, authenticated;
grant select, update on table public.portal_settings to authenticated;

drop policy if exists portal_settings_admin_read on public.portal_settings;
create policy portal_settings_admin_read on public.portal_settings for select to authenticated
using ((select private.is_admin()));

drop policy if exists portal_settings_admin_update on public.portal_settings;
create policy portal_settings_admin_update on public.portal_settings for update to authenticated
using ((select private.is_admin()))
with check ((select private.is_admin()));

create or replace function private.enforce_teacher_publication_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  author_role public.cpo_staff_role;
  publication_limit integer;
  active_publication_count bigint;
begin
  if new.status = 'archived' then
    return new;
  end if;

  if tg_op = 'UPDATE' and old.status <> 'archived' and old.author_id = new.author_id then
    return new;
  end if;

  select p.role into author_role
  from public.profiles p
  where p.id = new.author_id;

  if author_role is distinct from 'teacher'::public.cpo_staff_role then
    return new;
  end if;

  -- Serialize writes per teacher so concurrent requests cannot exceed the cap.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(new.author_id::text, 0));

  select setting_value into publication_limit
  from public.portal_settings
  where setting_key = 'teacher_active_publication_limit';

  if publication_limit is null then
    raise exception using
      errcode = '55000',
      message = 'CPO_TEACHER_PUBLICATION_LIMIT_NOT_CONFIGURED';
  end if;

  select count(*) into active_publication_count
  from public.publications p
  where p.author_id = new.author_id
    and p.status <> 'archived'
    and (tg_op = 'INSERT' or p.id <> new.id);

  if active_publication_count >= publication_limit then
    raise exception using
      errcode = '23514',
      message = 'CPO_TEACHER_PUBLICATION_LIMIT_REACHED';
  end if;

  return new;
end;
$$;

revoke all on function private.enforce_teacher_publication_limit() from public, anon, authenticated;

drop trigger if exists publications_enforce_teacher_limit on public.publications;
create trigger publications_enforce_teacher_limit
before insert or update of author_id, status on public.publications
for each row execute function private.enforce_teacher_publication_limit();
