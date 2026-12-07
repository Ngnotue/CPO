-- Allow administrators to maintain official classes and subjects without deleting
-- values that may already be referenced by publications.
-- Seed generic starter entries only when the corresponding lists are empty;
-- administrators should review them against the school's official curriculum.
insert into public.school_classes (name, sort_order)
select seed.name, seed.sort_order
from (values
	('6e', 10), ('5e', 20), ('4e', 30), ('3e', 40),
	('Seconde', 50), ('Première', 60), ('Terminale', 70)
) as seed(name, sort_order)
where not exists (select 1 from public.school_classes);

insert into public.subjects (name)
select seed.name
from (values
	('Français'), ('Anglais'), ('Mathématiques'), ('Informatique'),
	('Physique'), ('Chimie'), ('Histoire-Géographie')
) as seed(name)
where not exists (select 1 from public.subjects);

grant insert, update on table public.school_classes, public.subjects to authenticated;

drop policy if exists school_classes_read_active on public.school_classes;
drop policy if exists school_classes_public_read_active on public.school_classes;
drop policy if exists school_classes_staff_read on public.school_classes;
create policy school_classes_public_read_active on public.school_classes for select to anon
using (is_active);
create policy school_classes_staff_read on public.school_classes for select to authenticated
using (is_active or (select private.is_active_staff()));
drop policy if exists school_classes_admin_insert on public.school_classes;
create policy school_classes_admin_insert on public.school_classes for insert to authenticated
with check ((select private.is_admin()));
drop policy if exists school_classes_admin_update on public.school_classes;
create policy school_classes_admin_update on public.school_classes for update to authenticated
using ((select private.is_admin()))
with check ((select private.is_admin()));

drop policy if exists subjects_read_active on public.subjects;
drop policy if exists subjects_public_read_active on public.subjects;
drop policy if exists subjects_staff_read on public.subjects;
create policy subjects_public_read_active on public.subjects for select to anon
using (is_active);
create policy subjects_staff_read on public.subjects for select to authenticated
using (is_active or (select private.is_active_staff()));
drop policy if exists subjects_admin_insert on public.subjects;
create policy subjects_admin_insert on public.subjects for insert to authenticated
with check ((select private.is_admin()));
drop policy if exists subjects_admin_update on public.subjects;
create policy subjects_admin_update on public.subjects for update to authenticated
using ((select private.is_admin()))
with check ((select private.is_admin()));