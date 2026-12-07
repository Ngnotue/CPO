-- Expose storage aggregates to the backend without exposing object listings to staff clients.
create or replace function public.cpo_storage_usage()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with bucket_usage as (
    select
      b.id as bucket_id,
      count(o.id)::bigint as object_count,
      coalesce(sum(
        case
          when o.metadata ->> 'size' ~ '^[0-9]+$' then (o.metadata ->> 'size')::numeric
          else 0::numeric
        end
      ), 0::numeric) as used_bytes
    from storage.buckets b
    left join storage.objects o on o.bucket_id = b.id
    where b.id in ('cpo-public', 'cpo-private-documents')
    group by b.id
  ),
  largest_files as (
    select
      o.bucket_id,
      coalesce(f.original_name, 'Fichier sans métadonnées') as name,
      case
        when o.metadata ->> 'size' ~ '^[0-9]+$' then (o.metadata ->> 'size')::numeric
        else 0::numeric
      end as size_bytes,
      o.created_at
    from storage.objects o
    left join public.publication_files f
      on f.bucket_id = o.bucket_id and f.object_path = o.name
    where o.bucket_id in ('cpo-public', 'cpo-private-documents')
    order by size_bytes desc, o.created_at desc
    limit 5
  )
  select jsonb_build_object(
    'buckets', coalesce((
      select jsonb_agg(jsonb_build_object(
        'bucket_id', bucket_id,
        'object_count', object_count,
        'used_bytes', used_bytes
      ) order by bucket_id)
      from bucket_usage
    ), '[]'::jsonb),
    'largest_files', coalesce((
      select jsonb_agg(jsonb_build_object(
        'bucket_id', bucket_id,
        'name', name,
        'size_bytes', size_bytes,
        'created_at', created_at
      ) order by size_bytes desc, created_at desc)
      from largest_files
    ), '[]'::jsonb)
  );
$$;

revoke all on function public.cpo_storage_usage() from public, anon, authenticated;
grant execute on function public.cpo_storage_usage() to service_role;
