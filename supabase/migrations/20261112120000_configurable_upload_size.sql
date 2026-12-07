-- Let administrators choose the per-file limit in whole MiB.
-- The value is stored as bytes so the API and Supabase Storage share one source of truth.

alter table public.portal_settings
  alter column setting_value type bigint using setting_value::bigint;
alter table public.portal_settings
  drop constraint if exists portal_settings_setting_value_check;
alter table public.portal_settings
  add constraint portal_settings_setting_value_check
  check (setting_value between 1 and 9007199254740991);

insert into public.portal_settings (setting_key, setting_value)
values ('max_upload_size_bytes', 104857600)
on conflict (setting_key) do nothing;

create or replace function private.sync_upload_limit_to_storage()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  bucket_count integer;
begin
  if new.setting_key <> 'max_upload_size_bytes' then
    return new;
  end if;

  update storage.buckets
  set file_size_limit = new.setting_value
  where id in ('cpo-public', 'cpo-private-documents');
  get diagnostics bucket_count = row_count;

  if bucket_count <> 2 then
    raise exception using
      errcode = '55000',
      message = 'CPO_UPLOAD_BUCKETS_NOT_CONFIGURED';
  end if;

  return new;
end;
$$;

revoke all on function private.sync_upload_limit_to_storage() from public, anon, authenticated;

drop trigger if exists portal_settings_sync_upload_limit on public.portal_settings;
create trigger portal_settings_sync_upload_limit
  after insert or update of setting_value on public.portal_settings
  for each row execute function private.sync_upload_limit_to_storage();

-- Synchronize the existing buckets to the seeded or previously configured value.
update storage.buckets
set file_size_limit = (
  select setting_value from public.portal_settings
  where setting_key = 'max_upload_size_bytes'
)
where id in ('cpo-public', 'cpo-private-documents');

-- Replace the initial fixed 100 MiB metadata check with a check against the setting.
alter table public.publication_files
  drop constraint if exists publication_files_size_bytes_check;

create or replace function private.enforce_publication_file_size_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  upload_limit bigint;
begin
  if new.size_bytes < 1 then
    raise exception using
      errcode = '23514',
      message = 'CPO_UPLOAD_SIZE_INVALID';
  end if;

  select setting_value into upload_limit
  from public.portal_settings
  where setting_key = 'max_upload_size_bytes';

  if upload_limit is null then
    raise exception using
      errcode = '55000',
      message = 'CPO_UPLOAD_SIZE_NOT_CONFIGURED';
  end if;

  if new.size_bytes > upload_limit then
    raise exception using
      errcode = '23514',
      message = 'CPO_UPLOAD_SIZE_LIMIT_REACHED';
  end if;

  return new;
end;
$$;

revoke all on function private.enforce_publication_file_size_limit() from public, anon, authenticated;

drop trigger if exists publication_files_enforce_size_limit on public.publication_files;
create trigger publication_files_enforce_size_limit
  before insert or update of size_bytes on public.publication_files
  for each row execute function private.enforce_publication_file_size_limit();

-- Teachers may read this non-sensitive setting to validate files before upload.
drop policy if exists portal_settings_staff_upload_read on public.portal_settings;
create policy portal_settings_staff_upload_read on public.portal_settings for select to authenticated
using (setting_key = 'max_upload_size_bytes' and (select private.is_active_staff()));
