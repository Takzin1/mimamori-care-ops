-- db/regulatory_store.sql
-- REGULATORY PATCH store (ADR 0022): official sources, revisions, diffs, updates,
-- requirements, templates and field mappings (national, shared), and per-tenant
-- documents, document versions, patch sets, patches, evidence and measurements.
-- Plus a content-addressed blob table for immutable originals and document versions.
--
-- Same rules as the Case and Framework stores (ADR 0002, ADR 0016, ADR 0021):
--   * every tenant row and lookup is scoped by tenant_id
--   * RLS enabled; anon/authenticated have no access
--   * tables are read-only to service_role; all writes go through SECURITY DEFINER RPCs
--   * each record is stored as the application's JSON (`doc`, round-tripped exactly)
--     with typed key columns that CHECK constraints keep equal to the JSON
--   * invariants are enforced in the database too:
--       - official revisions, document versions, patch sets, evidence, measurements
--         and blobs are immutable (no update, no delete)
--       - a blob's key is the SHA-256 of its bytes (computed in SQL)
--       - a verified mapping was verified by someone other than its proposer and
--         names an official basis; its content cannot change after proposal
--       - an applied patch carries its approval; applied history cannot be rewritten
--       - the evidence chain is gap-free and linked by hash per tenant
--       - compare-and-set on mapping version, document version and patch state
-- Re-runnable.

-- ── National (shared) data ─────────────────────────────────────────────

create table if not exists public.regulatory_sources (
  source_id text primary key check (source_id ~ '^[A-Za-z0-9._:@-]{1,160}$'),
  doc jsonb not null check (jsonb_typeof(doc) = 'object' and doc->>'sourceId' = source_id),
  ord bigint generated always as identity
);

create table if not exists public.regulatory_revisions (
  revision_id text primary key check (char_length(revision_id) between 1 and 200),
  source_id text not null references public.regulatory_sources (source_id),
  content_hash text not null check (content_hash ~ '^[0-9a-f]{64}$'),
  doc jsonb not null check (
    jsonb_typeof(doc) = 'object'
    and doc->>'revisionId' = revision_id
    and doc->>'sourceId' = source_id
    and doc->>'contentHash' = content_hash
  ),
  ord bigint generated always as identity
);
create index if not exists regulatory_revisions_source_idx on public.regulatory_revisions (source_id, ord);

create table if not exists public.regulatory_diffs (
  diff_id text primary key check (char_length(diff_id) between 1 and 200),
  from_revision_id text references public.regulatory_revisions (revision_id),
  to_revision_id text not null references public.regulatory_revisions (revision_id),
  doc jsonb not null check (
    jsonb_typeof(doc) = 'object'
    and doc->>'diffId' = diff_id
    and doc->>'toRevisionId' = to_revision_id
    and (doc->>'fromRevisionId') is not distinct from from_revision_id
  ),
  ord bigint generated always as identity
);
create index if not exists regulatory_diffs_pair_idx on public.regulatory_diffs (to_revision_id, from_revision_id, ord);

create table if not exists public.regulatory_updates (
  update_id text primary key check (char_length(update_id) between 1 and 200),
  doc jsonb not null check (jsonb_typeof(doc) = 'object' and doc->>'updateId' = update_id),
  ord bigint generated always as identity
);

create table if not exists public.regulatory_requirements (
  requirement_id text primary key check (char_length(requirement_id) between 1 and 200),
  doc jsonb not null check (jsonb_typeof(doc) = 'object' and doc->>'requirementId' = requirement_id),
  ord bigint generated always as identity
);

create table if not exists public.regulatory_templates (
  template_id text primary key check (char_length(template_id) between 1 and 200),
  doc jsonb not null check (jsonb_typeof(doc) = 'object' and doc->>'templateId' = template_id),
  ord bigint generated always as identity
);

create table if not exists public.regulatory_mappings (
  mapping_id text primary key check (char_length(mapping_id) between 1 and 200),
  document_template_id text not null,
  mapping_version integer not null check (mapping_version >= 1),
  review_status text not null check (review_status in ('candidate', 'verified', 'rejected')),
  proposed_by text not null check (char_length(proposed_by) between 1 and 200),
  verified_by text,
  doc jsonb not null check (
    jsonb_typeof(doc) = 'object'
    and doc->>'mappingId' = mapping_id
    and doc->>'documentTemplateId' = document_template_id
    and (doc->>'mappingVersion')::int = mapping_version
    and doc->>'reviewStatus' = review_status
    and doc->>'proposedBy' = proposed_by
    and (doc->>'verifiedBy') is not distinct from verified_by
  ),
  ord bigint generated always as identity,
  -- Four-eyes: a mapping is verified by someone other than its proposer, against an official basis.
  check (review_status <> 'verified' or (verified_by is not null and verified_by <> proposed_by)),
  check (review_status <> 'verified' or jsonb_typeof(doc->'sourceReference') = 'object')
);
create index if not exists regulatory_mappings_template_idx on public.regulatory_mappings (document_template_id, ord);

-- ── Tenant data ────────────────────────────────────────────────────────

create table if not exists public.regulatory_documents (
  tenant_id text not null check (tenant_id ~ '^[A-Za-z0-9._:@-]{1,160}$'),
  document_id text not null check (char_length(document_id) between 1 and 200),
  current_version integer not null check (current_version >= 1),
  doc jsonb not null check (
    jsonb_typeof(doc) = 'object'
    and doc->>'tenantId' = tenant_id
    and doc->>'documentId' = document_id
    and (doc->>'currentVersion')::int = current_version
  ),
  ord bigint generated always as identity,
  primary key (tenant_id, document_id)
);

create table if not exists public.regulatory_document_versions (
  tenant_id text not null,
  document_id text not null,
  version integer not null check (version >= 1),
  content_hash text not null check (content_hash ~ '^[0-9a-f]{64}$'),
  doc jsonb not null check (
    jsonb_typeof(doc) = 'object'
    and doc->>'tenantId' = tenant_id
    and doc->>'documentId' = document_id
    and (doc->>'version')::int = version
    and doc->>'contentHash' = content_hash
    and doc->>'blobPath' = 'sha256/' || substr(content_hash, 1, 2) || '/' || substr(content_hash, 3, 2) || '/' || content_hash
  ),
  primary key (tenant_id, document_id, version),
  foreign key (tenant_id, document_id) references public.regulatory_documents (tenant_id, document_id)
);

create table if not exists public.regulatory_patch_sets (
  tenant_id text not null,
  patch_set_id text not null check (char_length(patch_set_id) between 1 and 200),
  target_document_id text not null,
  doc jsonb not null check (
    jsonb_typeof(doc) = 'object'
    and doc->>'tenantId' = tenant_id
    and doc->>'patchSetId' = patch_set_id
    and doc->>'targetDocumentId' = target_document_id
  ),
  ord bigint generated always as identity,
  primary key (tenant_id, patch_set_id),
  foreign key (tenant_id, target_document_id) references public.regulatory_documents (tenant_id, document_id)
);

create table if not exists public.regulatory_patches (
  tenant_id text not null,
  patch_id text not null check (char_length(patch_id) between 1 and 200),
  patch_set_id text not null,
  status text not null check (status in ('DETECTED', 'MAPPED', 'PATCH_PROPOSED', 'REVIEW_REQUIRED', 'APPROVED', 'APPLIED', 'REJECTED', 'ROLLED_BACK')),
  updated_at text not null,
  doc jsonb not null check (
    jsonb_typeof(doc) = 'object'
    and doc->>'tenantId' = tenant_id
    and doc->>'patchId' = patch_id
    and doc->>'patchSetId' = patch_set_id
    and doc->>'status' = status
    and doc->>'updatedAt' = updated_at
  ),
  ord bigint generated always as identity,
  primary key (tenant_id, patch_id),
  foreign key (tenant_id, patch_set_id) references public.regulatory_patch_sets (tenant_id, patch_set_id),
  -- Nothing reaches a document without an approval on record.
  check (status not in ('APPLIED', 'ROLLED_BACK') or (
    doc->>'approvedBy' is not null and doc->>'approvedAt' is not null and doc->>'appliedVersion' is not null))
);
create index if not exists regulatory_patches_set_idx on public.regulatory_patches (tenant_id, patch_set_id, ord);

create table if not exists public.regulatory_evidence (
  tenant_id text not null check (tenant_id ~ '^[A-Za-z0-9._:@-]{1,160}$'),
  seq bigint not null check (seq >= 1),
  event_type text not null,
  subject_id text not null,
  hash text not null check (hash ~ '^[0-9a-f]{64}$'),
  prev_hash text not null check (prev_hash = 'genesis' or prev_hash ~ '^[0-9a-f]{64}$'),
  doc jsonb not null check (
    jsonb_typeof(doc) = 'object'
    and doc->>'tenantId' = tenant_id
    and (doc->>'seq')::bigint = seq
    and doc->>'type' = event_type
    and doc->>'subjectId' = subject_id
    and doc->>'hash' = hash
    and doc->>'prevHash' = prev_hash
  ),
  primary key (tenant_id, seq),
  check ((seq = 1) = (prev_hash = 'genesis'))
);
create index if not exists regulatory_evidence_subject_idx on public.regulatory_evidence (tenant_id, subject_id);

create table if not exists public.regulatory_measurements (
  tenant_id text not null check (tenant_id ~ '^[A-Za-z0-9._:@-]{1,160}$'),
  record_id text not null check (char_length(record_id) between 1 and 200),
  doc jsonb not null check (jsonb_typeof(doc) = 'object' and doc->>'tenantId' = tenant_id and doc->>'recordId' = record_id),
  ord bigint generated always as identity,
  primary key (tenant_id, record_id)
);

-- Content-addressed originals and document versions. The key is computed from the bytes.
create table if not exists public.regulatory_blobs (
  sha256 text primary key check (sha256 ~ '^[0-9a-f]{64}$'),
  bytes bytea not null check (octet_length(bytes) <= 32 * 1024 * 1024),
  created_at timestamptz not null default now(),
  check (encode(pg_catalog.sha256(bytes), 'hex') = sha256)
);

-- ── Guards ─────────────────────────────────────────────────────────────

create or replace function public.regulatory_forbid_change()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'regulatory_immutable: %', tg_table_name using errcode = '42501';
end;
$$;

do $$
declare
  t text;
begin
  foreach t in array array['regulatory_document_versions', 'regulatory_patch_sets', 'regulatory_evidence', 'regulatory_measurements', 'regulatory_blobs'] loop
    execute format('drop trigger if exists %I on public.%I', t || '_immutable', t);
    execute format('create trigger %I before update or delete on public.%I for each row execute function public.regulatory_forbid_change()', t || '_immutable', t);
  end loop;
  foreach t in array array['regulatory_revisions', 'regulatory_mappings', 'regulatory_documents', 'regulatory_patches'] loop
    execute format('drop trigger if exists %I on public.%I', t || '_no_delete', t);
    execute format('create trigger %I before delete on public.%I for each row execute function public.regulatory_forbid_change()', t || '_no_delete', t);
  end loop;
end;
$$;

-- A revision's content never changes; only its extraction status and note do.
create or replace function public.regulatory_guard_revision()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.revision_id is distinct from old.revision_id
     or new.source_id is distinct from old.source_id
     or new.content_hash is distinct from old.content_hash
     or (new.doc - 'extractionStatus' - 'extractionNote') is distinct from (old.doc - 'extractionStatus' - 'extractionNote') then
    raise exception 'regulatory_revision_immutable' using errcode = '42501';
  end if;
  return new;
end;
$$;
drop trigger if exists regulatory_revision_guard on public.regulatory_revisions;
create trigger regulatory_revision_guard before update on public.regulatory_revisions
  for each row execute function public.regulatory_guard_revision();

-- A mapping's content is fixed at proposal; review decisions only move its status forward in version.
create or replace function public.regulatory_guard_mapping()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  review_keys text[] := array['reviewStatus', 'verifiedBy', 'verifiedAt', 'mappingVersion', 'reviewNote'];
begin
  if new.mapping_id is distinct from old.mapping_id
     or new.document_template_id is distinct from old.document_template_id
     or new.proposed_by is distinct from old.proposed_by
     or (new.doc - review_keys) is distinct from (old.doc - review_keys)
     or new.mapping_version <= old.mapping_version then
    raise exception 'regulatory_mapping_immutable' using errcode = '42501';
  end if;
  return new;
end;
$$;
drop trigger if exists regulatory_mapping_guard on public.regulatory_mappings;
create trigger regulatory_mapping_guard before update on public.regulatory_mappings
  for each row execute function public.regulatory_guard_mapping();

-- A document's metadata is fixed; its current version only moves forward.
create or replace function public.regulatory_guard_document()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.tenant_id is distinct from old.tenant_id
     or new.document_id is distinct from old.document_id
     or (new.doc - 'currentVersion') is distinct from (old.doc - 'currentVersion')
     or new.current_version <= old.current_version then
    raise exception 'regulatory_document_immutable' using errcode = '42501';
  end if;
  return new;
end;
$$;
drop trigger if exists regulatory_document_guard on public.regulatory_documents;
create trigger regulatory_document_guard before update on public.regulatory_documents
  for each row execute function public.regulatory_guard_document();

-- Patch state: identity is fixed; applied and rolled-back items are history.
create or replace function public.regulatory_guard_patch()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.tenant_id is distinct from old.tenant_id
     or new.patch_id is distinct from old.patch_id
     or new.patch_set_id is distinct from old.patch_set_id
     or new.doc->'targetField' is distinct from old.doc->'targetField'
     or new.doc->>'targetDocumentId' is distinct from old.doc->>'targetDocumentId' then
    raise exception 'regulatory_patch_immutable' using errcode = '42501';
  end if;
  if (new.status = 'APPLIED' and old.status not in ('APPROVED', 'APPLIED'))
     or (old.status = 'APPLIED' and new.status not in ('APPLIED', 'ROLLED_BACK'))
     or (old.status = 'ROLLED_BACK') then
    raise exception 'regulatory_patch_transition_forbidden: % -> %', old.status, new.status using errcode = '42501';
  end if;
  return new;
end;
$$;
drop trigger if exists regulatory_patch_guard on public.regulatory_patches;
create trigger regulatory_patch_guard before update on public.regulatory_patches
  for each row execute function public.regulatory_guard_patch();

-- The evidence chain is gap-free and hash-linked per tenant.
create or replace function public.regulatory_guard_evidence_link()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.seq > 1 and not exists (
    select 1 from public.regulatory_evidence e
     where e.tenant_id = new.tenant_id and e.seq = new.seq - 1 and e.hash = new.prev_hash
  ) then
    raise exception 'regulatory_evidence_chain_broken' using errcode = '23514';
  end if;
  return new;
end;
$$;
drop trigger if exists regulatory_evidence_link on public.regulatory_evidence;
create trigger regulatory_evidence_link before insert on public.regulatory_evidence
  for each row execute function public.regulatory_guard_evidence_link();

alter table public.regulatory_sources enable row level security;
alter table public.regulatory_revisions enable row level security;
alter table public.regulatory_diffs enable row level security;
alter table public.regulatory_updates enable row level security;
alter table public.regulatory_requirements enable row level security;
alter table public.regulatory_templates enable row level security;
alter table public.regulatory_mappings enable row level security;
alter table public.regulatory_documents enable row level security;
alter table public.regulatory_document_versions enable row level security;
alter table public.regulatory_patch_sets enable row level security;
alter table public.regulatory_patches enable row level security;
alter table public.regulatory_evidence enable row level security;
alter table public.regulatory_measurements enable row level security;
alter table public.regulatory_blobs enable row level security;

revoke all on table public.regulatory_sources, public.regulatory_revisions, public.regulatory_diffs,
  public.regulatory_updates, public.regulatory_requirements, public.regulatory_templates,
  public.regulatory_mappings, public.regulatory_documents, public.regulatory_document_versions,
  public.regulatory_patch_sets, public.regulatory_patches, public.regulatory_evidence,
  public.regulatory_measurements, public.regulatory_blobs
  from public, anon, authenticated;
revoke insert, update, delete, truncate on table public.regulatory_sources, public.regulatory_revisions, public.regulatory_diffs,
  public.regulatory_updates, public.regulatory_requirements, public.regulatory_templates,
  public.regulatory_mappings, public.regulatory_documents, public.regulatory_document_versions,
  public.regulatory_patch_sets, public.regulatory_patches, public.regulatory_evidence,
  public.regulatory_measurements, public.regulatory_blobs
  from service_role;
grant select on table public.regulatory_sources, public.regulatory_revisions, public.regulatory_diffs,
  public.regulatory_updates, public.regulatory_requirements, public.regulatory_templates,
  public.regulatory_mappings, public.regulatory_documents, public.regulatory_document_versions,
  public.regulatory_patch_sets, public.regulatory_patches, public.regulatory_evidence,
  public.regulatory_measurements, public.regulatory_blobs
  to service_role;

-- ── RPCs: national data ────────────────────────────────────────────────

create or replace function public.regulatory_get_source(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('source', (select s.doc from public.regulatory_sources s where s.source_id = p_payload->>'sourceId'));
$$;

-- Insert-if-absent; returns the stored record.
create or replace function public.regulatory_put_source(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  s jsonb := p_payload->'source';
begin
  insert into public.regulatory_sources (source_id, doc) values (s->>'sourceId', s)
  on conflict (source_id) do nothing;
  return jsonb_build_object('source', (select x.doc from public.regulatory_sources x where x.source_id = s->>'sourceId'));
end;
$$;

create or replace function public.regulatory_list_sources(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('sources', coalesce((select jsonb_agg(s.doc order by s.ord) from public.regulatory_sources s), '[]'::jsonb));
$$;

create or replace function public.regulatory_get_revision(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('revision', (select r.doc from public.regulatory_revisions r where r.revision_id = p_payload->>'revisionId'));
$$;

create or replace function public.regulatory_insert_revision(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  r jsonb := p_payload->'revision';
begin
  insert into public.regulatory_revisions (revision_id, source_id, content_hash, doc)
  values (r->>'revisionId', r->>'sourceId', r->>'contentHash', r);
  return jsonb_build_object('ok', true);
exception
  when unique_violation then return jsonb_build_object('conflict', 'duplicate');
end;
$$;

create or replace function public.regulatory_set_revision_extraction(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  update public.regulatory_revisions
     set doc = doc || jsonb_build_object('extractionStatus', p_payload->'status', 'extractionNote', p_payload->'note')
   where revision_id = p_payload->>'revisionId';
  if not found then
    return jsonb_build_object('conflict', 'duplicate');
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.regulatory_list_revisions(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('revisions', coalesce((
    select jsonb_agg(r.doc order by r.ord) from public.regulatory_revisions r where r.source_id = p_payload->>'sourceId'), '[]'::jsonb));
$$;

-- Diffs are derived deterministically from two revisions: re-running replaces them.
create or replace function public.regulatory_put_diffs(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  d jsonb;
begin
  for d in select value from jsonb_array_elements(coalesce(p_payload->'diffs', '[]'::jsonb)) loop
    insert into public.regulatory_diffs (diff_id, from_revision_id, to_revision_id, doc)
    values (d->>'diffId', d->>'fromRevisionId', d->>'toRevisionId', d)
    on conflict (diff_id) do update
      set from_revision_id = excluded.from_revision_id, to_revision_id = excluded.to_revision_id, doc = excluded.doc;
  end loop;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.regulatory_get_diff(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('diff', (select d.doc from public.regulatory_diffs d where d.diff_id = p_payload->>'diffId'));
$$;

-- A filter key that is present (even as null) filters; an absent key does not.
create or replace function public.regulatory_list_diffs(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('diffs', coalesce((
    select jsonb_agg(d.doc order by d.ord) from public.regulatory_diffs d
     where (not (p_payload ? 'toRevisionId') or d.to_revision_id = p_payload->>'toRevisionId')
       and (not (p_payload ? 'fromRevisionId') or d.from_revision_id is not distinct from p_payload->>'fromRevisionId')), '[]'::jsonb));
$$;

create or replace function public.regulatory_put_update(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  u jsonb := p_payload->'update';
begin
  insert into public.regulatory_updates (update_id, doc) values (u->>'updateId', u)
  on conflict (update_id) do update set doc = excluded.doc;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.regulatory_get_update(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('update', (select u.doc from public.regulatory_updates u where u.update_id = p_payload->>'updateId'));
$$;

create or replace function public.regulatory_list_updates(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('updates', coalesce((select jsonb_agg(u.doc order by u.ord) from public.regulatory_updates u), '[]'::jsonb));
$$;

create or replace function public.regulatory_put_requirement(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  r jsonb := p_payload->'requirement';
begin
  insert into public.regulatory_requirements (requirement_id, doc) values (r->>'requirementId', r)
  on conflict (requirement_id) do update set doc = excluded.doc;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.regulatory_list_requirements(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('requirements', coalesce((select jsonb_agg(r.doc order by r.ord) from public.regulatory_requirements r), '[]'::jsonb));
$$;

create or replace function public.regulatory_put_template(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  t jsonb := p_payload->'template';
begin
  insert into public.regulatory_templates (template_id, doc) values (t->>'templateId', t)
  on conflict (template_id) do update set doc = excluded.doc;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.regulatory_get_template(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('template', (select t.doc from public.regulatory_templates t where t.template_id = p_payload->>'templateId'));
$$;

create or replace function public.regulatory_list_templates(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('templates', coalesce((select jsonb_agg(t.doc order by t.ord) from public.regulatory_templates t), '[]'::jsonb));
$$;

-- Insert when absent (expectedVersion null), or replace when expectedVersion matches.
create or replace function public.regulatory_put_mapping(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  m jsonb := p_payload->'mapping';
  expected integer := (p_payload->>'expectedVersion')::int;
begin
  if expected is null then
    begin
      insert into public.regulatory_mappings (mapping_id, document_template_id, mapping_version, review_status, proposed_by, verified_by, doc)
      values (m->>'mappingId', m->>'documentTemplateId', (m->>'mappingVersion')::int, m->>'reviewStatus', m->>'proposedBy', m->>'verifiedBy', m);
    exception
      when unique_violation then return jsonb_build_object('conflict', 'duplicate');
    end;
    return jsonb_build_object('ok', true);
  end if;
  update public.regulatory_mappings
     set mapping_version = (m->>'mappingVersion')::int, review_status = m->>'reviewStatus',
         verified_by = m->>'verifiedBy', doc = m
   where mapping_id = m->>'mappingId' and mapping_version = expected;
  if not found then
    return jsonb_build_object('conflict', 'duplicate');
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.regulatory_get_mapping(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('mapping', (select m.doc from public.regulatory_mappings m where m.mapping_id = p_payload->>'mappingId'));
$$;

create or replace function public.regulatory_list_mappings(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('mappings', coalesce((
    select jsonb_agg(m.doc order by m.ord) from public.regulatory_mappings m
     where not (p_payload ? 'documentTemplateId') or m.document_template_id = p_payload->>'documentTemplateId'), '[]'::jsonb));
$$;

-- ── RPCs: tenant data (every lookup is scoped by tenant_id) ────────────

create or replace function public.regulatory_insert_document(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  d jsonb := p_payload->'document';
begin
  insert into public.regulatory_documents (tenant_id, document_id, current_version, doc)
  values (d->>'tenantId', d->>'documentId', (d->>'currentVersion')::int, d);
  return jsonb_build_object('ok', true);
exception
  when unique_violation then return jsonb_build_object('conflict', 'duplicate');
end;
$$;

create or replace function public.regulatory_get_document(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('document', (
    select d.doc from public.regulatory_documents d where d.tenant_id = p_payload->>'tenantId' and d.document_id = p_payload->>'documentId'));
$$;

create or replace function public.regulatory_list_documents(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('documents', coalesce((
    select jsonb_agg(d.doc order by d.ord) from public.regulatory_documents d where d.tenant_id = p_payload->>'tenantId'), '[]'::jsonb));
$$;

create or replace function public.regulatory_advance_document_version(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  next_version integer := (p_payload->>'nextVersion')::int;
begin
  update public.regulatory_documents
     set current_version = next_version, doc = doc || jsonb_build_object('currentVersion', next_version)
   where tenant_id = p_payload->>'tenantId' and document_id = p_payload->>'documentId'
     and current_version = (p_payload->>'expectedVersion')::int;
  if not found then
    return jsonb_build_object('conflict', 'document_version_stale');
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.regulatory_insert_document_version(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v jsonb := p_payload->'version';
begin
  insert into public.regulatory_document_versions (tenant_id, document_id, version, content_hash, doc)
  values (v->>'tenantId', v->>'documentId', (v->>'version')::int, v->>'contentHash', v);
  return jsonb_build_object('ok', true);
exception
  when unique_violation or foreign_key_violation then return jsonb_build_object('conflict', 'document_version_stale');
end;
$$;

create or replace function public.regulatory_get_document_version(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('version', (
    select v.doc from public.regulatory_document_versions v
     where v.tenant_id = p_payload->>'tenantId' and v.document_id = p_payload->>'documentId' and v.version = (p_payload->>'version')::int));
$$;

create or replace function public.regulatory_list_document_versions(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('versions', coalesce((
    select jsonb_agg(v.doc order by v.version) from public.regulatory_document_versions v
     where v.tenant_id = p_payload->>'tenantId' and v.document_id = p_payload->>'documentId'), '[]'::jsonb));
$$;

create or replace function public.regulatory_insert_patch_set(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  s jsonb := p_payload->'patchSet';
begin
  insert into public.regulatory_patch_sets (tenant_id, patch_set_id, target_document_id, doc)
  values (s->>'tenantId', s->>'patchSetId', s->>'targetDocumentId', s);
  return jsonb_build_object('ok', true);
exception
  when unique_violation then return jsonb_build_object('conflict', 'duplicate');
end;
$$;

create or replace function public.regulatory_get_patch_set(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('patchSet', (
    select s.doc from public.regulatory_patch_sets s where s.tenant_id = p_payload->>'tenantId' and s.patch_set_id = p_payload->>'patchSetId'));
$$;

create or replace function public.regulatory_list_patch_sets(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('patchSets', coalesce((
    select jsonb_agg(s.doc order by s.ord) from public.regulatory_patch_sets s where s.tenant_id = p_payload->>'tenantId'), '[]'::jsonb));
$$;

-- Idempotent on patchId: an existing patch is returned unchanged.
create or replace function public.regulatory_insert_patch(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  p jsonb := p_payload->'patch';
  inserted integer;
begin
  insert into public.regulatory_patches (tenant_id, patch_id, patch_set_id, status, updated_at, doc)
  values (p->>'tenantId', p->>'patchId', p->>'patchSetId', p->>'status', p->>'updatedAt', p)
  on conflict (tenant_id, patch_id) do nothing;
  get diagnostics inserted = row_count;
  return jsonb_build_object('created', inserted = 1, 'patch', (
    select x.doc from public.regulatory_patches x where x.tenant_id = p->>'tenantId' and x.patch_id = p->>'patchId'));
end;
$$;

create or replace function public.regulatory_get_patch(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('patch', (
    select p.doc from public.regulatory_patches p where p.tenant_id = p_payload->>'tenantId' and p.patch_id = p_payload->>'patchId'));
$$;

create or replace function public.regulatory_list_patches(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('patches', coalesce((
    select jsonb_agg(p.doc order by p.ord) from public.regulatory_patches p
     where p.tenant_id = p_payload->>'tenantId' and p.patch_set_id = p_payload->>'patchSetId'), '[]'::jsonb));
$$;

-- Compare-and-set on (updatedAt, status).
create or replace function public.regulatory_update_patch(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  p jsonb := p_payload->'patch';
begin
  update public.regulatory_patches
     set status = p->>'status', updated_at = p->>'updatedAt', doc = p
   where tenant_id = p->>'tenantId' and patch_id = p->>'patchId'
     and updated_at = p_payload->'expected'->>'updatedAt' and status = p_payload->'expected'->>'status';
  if not found then
    return jsonb_build_object('conflict', 'patch_status_changed');
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- Append-only, gap-free, hash-linked. Serialized per tenant chain.
create or replace function public.regulatory_append_evidence(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  e jsonb := p_payload->'event';
begin
  perform pg_advisory_xact_lock(hashtextextended('regulatory_evidence:' || (e->>'tenantId'), 0));
  insert into public.regulatory_evidence (tenant_id, seq, event_type, subject_id, hash, prev_hash, doc)
  values (e->>'tenantId', (e->>'seq')::bigint, e->>'type', e->>'subjectId', e->>'hash', e->>'prevHash', e);
  return jsonb_build_object('ok', true);
exception
  when unique_violation or check_violation then return jsonb_build_object('conflict', 'duplicate');
end;
$$;

create or replace function public.regulatory_list_evidence(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('events', coalesce((
    select jsonb_agg(e.doc order by e.seq) from public.regulatory_evidence e
     where e.tenant_id = p_payload->>'tenantId'
       and (not (p_payload ? 'subjectIds')
            or e.subject_id in (select jsonb_array_elements_text(p_payload->'subjectIds')))), '[]'::jsonb));
$$;

create or replace function public.regulatory_last_evidence(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('event', (
    select e.doc from public.regulatory_evidence e where e.tenant_id = p_payload->>'tenantId' order by e.seq desc limit 1));
$$;

create or replace function public.regulatory_append_measurement(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  r jsonb := p_payload->'record';
begin
  insert into public.regulatory_measurements (tenant_id, record_id, doc) values (r->>'tenantId', r->>'recordId', r);
  return jsonb_build_object('ok', true);
exception
  when unique_violation then return jsonb_build_object('conflict', 'duplicate');
end;
$$;

create or replace function public.regulatory_list_measurements(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('records', coalesce((
    select jsonb_agg(m.doc order by m.ord) from public.regulatory_measurements m where m.tenant_id = p_payload->>'tenantId'), '[]'::jsonb));
$$;

-- ── RPCs: blobs (the database computes the key from the bytes) ─────────

create or replace function public.regulatory_put_blob(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  b bytea := decode(p_payload->>'bytesBase64', 'base64');
  h text := encode(pg_catalog.sha256(b), 'hex');
  inserted integer;
begin
  insert into public.regulatory_blobs (sha256, bytes) values (h, b) on conflict (sha256) do nothing;
  get diagnostics inserted = row_count;
  return jsonb_build_object('hash', h, 'created', inserted = 1);
end;
$$;

create or replace function public.regulatory_get_blob(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('bytesBase64', (
    select translate(encode(b.bytes, 'base64'), E'\n', '') from public.regulatory_blobs b where b.sha256 = p_payload->>'hash'));
$$;

create or replace function public.regulatory_has_blob(p_payload jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('exists', exists (select 1 from public.regulatory_blobs b where b.sha256 = p_payload->>'hash'));
$$;

-- ── Privileges: service_role executes RPCs; clients never do ───────────

do $$
declare
  fn text;
begin
  foreach fn in array array[
    'regulatory_get_source', 'regulatory_put_source', 'regulatory_list_sources',
    'regulatory_get_revision', 'regulatory_insert_revision', 'regulatory_set_revision_extraction', 'regulatory_list_revisions',
    'regulatory_put_diffs', 'regulatory_get_diff', 'regulatory_list_diffs',
    'regulatory_put_update', 'regulatory_get_update', 'regulatory_list_updates',
    'regulatory_put_requirement', 'regulatory_list_requirements',
    'regulatory_put_template', 'regulatory_get_template', 'regulatory_list_templates',
    'regulatory_put_mapping', 'regulatory_get_mapping', 'regulatory_list_mappings',
    'regulatory_insert_document', 'regulatory_get_document', 'regulatory_list_documents', 'regulatory_advance_document_version',
    'regulatory_insert_document_version', 'regulatory_get_document_version', 'regulatory_list_document_versions',
    'regulatory_insert_patch_set', 'regulatory_get_patch_set', 'regulatory_list_patch_sets',
    'regulatory_insert_patch', 'regulatory_get_patch', 'regulatory_list_patches', 'regulatory_update_patch',
    'regulatory_append_evidence', 'regulatory_list_evidence', 'regulatory_last_evidence',
    'regulatory_append_measurement', 'regulatory_list_measurements',
    'regulatory_put_blob', 'regulatory_get_blob', 'regulatory_has_blob'
  ] loop
    execute format('revoke execute on function public.%I(jsonb) from public, anon, authenticated', fn);
    execute format('grant execute on function public.%I(jsonb) to service_role', fn);
  end loop;
end;
$$;

revoke execute on function public.regulatory_forbid_change() from public, anon, authenticated;
revoke execute on function public.regulatory_guard_revision() from public, anon, authenticated;
revoke execute on function public.regulatory_guard_mapping() from public, anon, authenticated;
revoke execute on function public.regulatory_guard_document() from public, anon, authenticated;
revoke execute on function public.regulatory_guard_patch() from public, anon, authenticated;
revoke execute on function public.regulatory_guard_evidence_link() from public, anon, authenticated;
