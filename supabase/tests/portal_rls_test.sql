begin;
select plan(43);

select ok((select relrowsecurity from pg_class where oid = 'public.profiles'::regclass), 'profiles has RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.school_classes'::regclass), 'school_classes has RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.subjects'::regclass), 'subjects has RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.publications'::regclass), 'publications has RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.publication_files'::regclass), 'publication_files has RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.school_results'::regclass), 'school_results has RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.audit_log'::regclass), 'audit_log has RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.portal_settings'::regclass), 'portal settings have RLS enabled');

select ok(has_table_privilege('anon', 'public.publications', 'select'), 'anonymous visitors can read the publication feed');
select ok(not has_table_privilege('anon', 'public.publications', 'insert,update,delete'), 'anonymous visitors cannot write publications');
select ok(has_table_privilege('authenticated', 'public.publications', 'insert,update,delete'), 'staff role has publication operations subject to RLS');
select ok(not has_table_privilege('anon', 'public.school_results', 'select,insert,update,delete'), 'anonymous visitors have no grants on student results');
select ok(has_table_privilege('authenticated', 'public.school_results', 'select,insert,update,delete'), 'signed-in role reaches results only through admin RLS policies');
select ok(not has_table_privilege('anon', 'public.audit_log', 'select,insert,update,delete'), 'anonymous visitors have no audit-log grants');
select ok(not has_table_privilege('authenticated', 'public.audit_log', 'insert,update,delete'), 'client roles cannot write the audit log');
select ok(not has_table_privilege('anon', 'public.portal_settings', 'select,insert,update,delete'), 'anonymous visitors cannot access portal settings');
select ok(has_table_privilege('authenticated', 'public.portal_settings', 'select,update'), 'authenticated staff can reach settings subject to RLS');
select ok(not has_table_privilege('authenticated', 'public.portal_settings', 'insert,delete'), 'staff clients cannot create or delete portal settings');
select is(
  (select setting_value from public.portal_settings where setting_key = 'teacher_active_publication_limit'),
  40,
  'teacher publication limit starts at the documented configurable value'
);
select ok(
  (select count(*) = 2 and bool_and(coalesce(qual, '') || ' ' || coalesce(with_check, '') like '%is_admin%')
    from pg_policies where schemaname = 'public' and tablename = 'portal_settings' and policyname in ('portal_settings_admin_read', 'portal_settings_admin_update')),
  'quota setting read and update policies are administrator-only'
);
select ok(
  exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'portal_settings' and policyname = 'portal_settings_staff_upload_read' and qual like '%max_upload_size_bytes%' and qual like '%is_active_staff%'),
  'active staff can read only the upload-size setting'
);
select is(
  (select setting_value from public.portal_settings where setting_key = 'max_upload_size_bytes'),
  104857600::bigint,
  'upload-size setting starts at 100 MiB'
);
select ok(
  exists (select 1 from pg_trigger where tgrelid = 'public.publications'::regclass and tgname = 'publications_enforce_teacher_limit' and not tgisinternal),
  'publication limit is enforced by a database trigger'
);
select ok(
  (select prosecdef from pg_proc where oid = 'private.enforce_teacher_publication_limit()'::regprocedure),
  'quota enforcement trigger runs with the required database privileges'
);
select ok(
  exists (select 1 from pg_trigger where tgrelid = 'public.portal_settings'::regclass and tgname = 'portal_settings_sync_upload_limit' and not tgisinternal),
  'upload setting changes synchronize storage bucket limits'
);
select ok(
  (select prosecdef from pg_proc where oid = 'private.sync_upload_limit_to_storage()'::regprocedure),
  'storage limit synchronization trigger runs with the required privileges'
);
select ok(
  exists (select 1 from pg_trigger where tgrelid = 'public.publication_files'::regclass and tgname = 'publication_files_enforce_size_limit' and not tgisinternal),
  'publication file metadata is checked against the configured upload limit'
);
select ok(
  (select prosecdef from pg_proc where oid = 'private.enforce_publication_file_size_limit()'::regprocedure),
  'file-size enforcement trigger runs with the required privileges'
);
select ok(
  (select prosecdef from pg_proc where oid = 'public.cpo_storage_usage()'::regprocedure),
  'storage usage aggregation runs as a security definer'
);
select ok(
  has_function_privilege('service_role', 'public.cpo_storage_usage()', 'execute'),
  'backend service role can query storage aggregates'
);
select ok(
  not has_function_privilege('authenticated', 'public.cpo_storage_usage()', 'execute'),
  'staff client roles cannot query storage aggregates directly'
);

select ok(
  has_table_privilege('authenticated', 'public.school_classes', 'insert,update')
    and not has_table_privilege('authenticated', 'public.school_classes', 'delete'),
  'class writes are granted without class deletion'
);
select ok(
  has_table_privilege('authenticated', 'public.subjects', 'insert,update')
    and not has_table_privilege('authenticated', 'public.subjects', 'delete'),
  'subject writes are granted without subject deletion'
);
select ok(
  exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'school_classes' and policyname = 'school_classes_public_read_active' and roles = array['anon'::name] and qual like '%is_active%'),
  'anonymous visitors can read only active classes'
);
select ok(
  exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'school_classes' and policyname = 'school_classes_staff_read' and qual like '%is_active_staff%'),
  'active staff can read inactive classes to preserve publication assignments'
);
select ok(
  exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'subjects' and policyname = 'subjects_public_read_active' and roles = array['anon'::name] and qual like '%is_active%'),
  'anonymous visitors can read only active subjects'
);
select ok(
  exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'subjects' and policyname = 'subjects_staff_read' and qual like '%is_active_staff%'),
  'active staff can read inactive subjects to preserve publication assignments'
);
select ok(
  (select count(*) = 4 and bool_and(coalesce(qual, '') || ' ' || coalesce(with_check, '') like '%is_admin%')
    from pg_policies
    where schemaname = 'public' and tablename in ('school_classes', 'subjects')
      and policyname in ('school_classes_admin_insert', 'school_classes_admin_update', 'subjects_admin_insert', 'subjects_admin_update')),
  'class and subject writes require the administrator role'
);

select is(
  (select count(*)::integer from pg_policies where schemaname = 'public' and tablename = 'school_results' and policyname in ('school_results_admin_read', 'school_results_admin_insert', 'school_results_admin_update', 'school_results_admin_delete')),
  4,
  'student results have separate admin-only operation policies'
);
select ok(
  (select bool_and(coalesce(qual, '') || ' ' || coalesce(with_check, '') like '%is_admin%') from pg_policies where schemaname = 'public' and tablename = 'school_results'),
  'every student-result policy checks the admin role'
);
select ok(
  (select bool_and(qual like '%author_id%' or with_check like '%author_id%') from pg_policies where schemaname = 'public' and tablename = 'publications' and policyname like 'publications_staff_%'),
  'teacher publication policies are owner-scoped'
);
select ok(
  (select count(*) = 2 from storage.buckets where id in ('cpo-public', 'cpo-private-documents')),
  'storage has configured CPO buckets'
);
select ok(
  (select bool_and(file_size_limit = 104857600) from storage.buckets where id in ('cpo-public', 'cpo-private-documents')),
  'CPO upload buckets use the documented 100 MiB limit'
);

select * from finish();
rollback;
