-- Bulk photo imports reuse verified gallery assets and the existing catalog
-- version. Each product is committed independently, with its assigned galleries.
set local lock_timeout = '3s';
set local statement_timeout = '30s';

create table app.product_variant_images (
  variant_id uuid not null references app.product_variants(id) on delete cascade,
  position smallint not null check (position between 0 and 3),
  media_id uuid not null references app.media_assets(id) on delete restrict,
  primary key (variant_id, position),
  unique (variant_id, media_id)
);
create index product_variant_images_media_idx on app.product_variant_images(media_id);
alter table app.product_variant_images enable row level security;
revoke all on app.product_variant_images from public, anon, authenticated, service_role;
grant select on app.product_variant_images to aro_api_executor, aro_media_executor;
grant select, insert, delete on app.product_variant_images to aro_catalog_admin_executor;
create policy variant_photos_reader on app.product_variant_images for select
  to aro_api_executor, aro_media_executor using (true);
create policy variant_photos_admin on app.product_variant_images
  to aro_catalog_admin_executor using ((select private.is_admin()))
  with check ((select private.is_admin()));

-- Use the same serialized publication and retirement boundary as general photos.
create trigger variant_photo_retirement_lock
  before insert or update or delete on app.product_variant_images
  for each statement execute function private.builtin_retirement_lock();
do $migration$
declare definition text; expanded text;
begin
  definition := pg_catalog.pg_get_functiondef('private.media_reference_retention()'::regprocedure);
  expanded := replace(definition, '''product_images'',''home_media'',''order_items''',
    '''product_images'',''home_media'',''order_items'',''product_variant_images''');
  if definition = expanded then raise exception 'Unexpected photo retention definition'; end if;
  execute expanded;
  definition := pg_catalog.pg_get_functiondef('private.media_has_references(uuid)'::regprocedure);
  expanded := replace(definition, 'select exists(select 1 from app.product_images where media_id=p_id)',
    'select exists(select 1 from app.product_variant_images where media_id=p_id)
      or exists(select 1 from app.product_images where media_id=p_id)');
  if definition = expanded then raise exception 'Unexpected photo reference definition'; end if;
  execute expanded;
end;
$migration$;
create trigger variant_photo_retention after insert or update or delete on app.product_variant_images
  for each row execute function private.media_reference_retention();

grant create on schema api to aro_catalog_admin_executor;
create function api.admin_match_photo_names(p_keys text[])
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require_catalog_admin();
  if p_keys is null or cardinality(p_keys) not between 1 and 100
    or exists(select 1 from unnest(p_keys) k where k is null or char_length(k) not between 1 and 240) then
    raise exception 'Revisa los nombres de archivo.' using errcode = '22023';
  end if;
  return (
    with keys as materialized (
      select key, ordinal, upper(btrim(key)) sku,
        trim(regexp_replace(private.admin_search_key(key), '[[:space:]_-]+', ' ', 'g')) name_key
      from unnest(p_keys) with ordinality as input(key, ordinal)
    ), sku_matches as materialized (
      select k.ordinal, v.id variant_id, v.product_id, v.merchant_sku, v.ml, v.label
      from keys k join app.product_variants v on v.merchant_sku = k.sku
    ), name_keys as materialized (
      select * from keys k where not exists(select 1 from sku_matches s where s.ordinal = k.ordinal)
    ), name_matches as (
      select distinct k.ordinal, p.id product_id
      from name_keys k join app.products p on
        trim(regexp_replace(private.admin_search_key(p.name), '[[:space:]_-]+', ' ', 'g')) = k.name_key
      union
      select k.ordinal, p.id from name_keys k join app.products p on p.slug = replace(k.name_key, ' ', '-')
    ), candidates as (
      select ordinal, product_id, variant_id, merchant_sku, ml, label from sku_matches
      union all
      select ordinal, product_id, null::uuid, null::text, null::integer, null::text from name_matches
    ), ranked as (
      select *, row_number() over (partition by ordinal order by product_id) rank from candidates
    )
    select jsonb_agg(coalesce((
      select jsonb_agg(jsonb_build_object('productId', p.id, 'productName', p.name,
        'brandName', coalesce(b.name, ''), 'version', p.version,
        'variantId', r.variant_id, 'variantLabel', coalesce(r.label, r.ml::text || ' ml', ''),
        'sku', r.merchant_sku) order by r.rank)
      from ranked r join app.products p on p.id = r.product_id
      left join app.brands b on b.id = p.brand_id
      where r.ordinal = k.ordinal and r.rank <= 2
    ), '[]'::jsonb) order by k.ordinal) from keys k
  );
end;
$$;

create function api.admin_save_photo_galleries(p_product_id uuid, p_expected_version bigint, p_galleries jsonb)
returns bigint language plpgsql volatile security definer set search_path = '' as $$
declare
  current_version bigint;
  entry jsonb;
  variant uuid;
  images uuid[];
  existing uuid[];
  item_count integer;
  changed boolean := false;
  seed_general boolean;
begin
  perform private.require_catalog_admin();
  if p_expected_version is null or p_expected_version < 1 or p_galleries is null
    or jsonb_typeof(p_galleries) <> 'array' or pg_column_size(p_galleries) > 98304 then
    raise exception 'Revisa las galerías seleccionadas.' using errcode = '22023';
  end if;
  if jsonb_array_length(p_galleries) not between 1 and 101 then
    raise exception 'Revisa las galerías seleccionadas.' using errcode = '22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(714482397);
  select version into current_version from app.products where id = p_product_id for update;
  if not found then raise exception 'El producto ya no está disponible.' using errcode = 'PT409'; end if;
  if (select count(distinct coalesce(value->>'variantId', 'general')) from jsonb_array_elements(p_galleries))
    <> jsonb_array_length(p_galleries) then
    raise exception 'Hay galerías repetidas.' using errcode = '22023';
  end if;
  seed_general := not exists(select 1 from app.product_images where product_id = p_product_id)
    and not exists(select 1 from jsonb_array_elements(p_galleries) where value->>'variantId' is null);
  for entry in select value from jsonb_array_elements(p_galleries) loop
    if jsonb_typeof(entry) <> 'object' or jsonb_typeof(entry->'images') is distinct from 'array' then
      raise exception 'Revisa las fotografías seleccionadas.' using errcode = '22023';
    end if;
    variant := (entry->>'variantId')::uuid;
    if variant is not null and not exists(select 1 from app.product_variants
      where id = variant and product_id = p_product_id) then
      raise exception 'La presentación ya no pertenece a este producto.' using errcode = 'PT409';
    end if;
    item_count := jsonb_array_length(entry->'images');
    if item_count not between 1 and 4 or exists(select 1 from jsonb_array_elements(entry->'images') i
      where jsonb_typeof(i) <> 'string' or i #>> '{}' not like '/media/public/dynamic/%') then
      raise exception 'Usa entre una y cuatro imágenes verificadas.' using errcode = '22023';
    end if;
    select array_agg(private.catalog_ready_image_for(src, 'product-gallery') order by ordinal)
      into images from jsonb_array_elements_text(entry->'images') with ordinality as files(src, ordinal);
    if (select count(distinct id) from unnest(images) id) <> item_count then
      raise exception 'La galería contiene imágenes repetidas.' using errcode = '22023';
    end if;
    if variant is null then
      select array_agg(media_id order by position) into existing from app.product_images where product_id = p_product_id;
    else
      select array_agg(media_id order by position) into existing from app.product_variant_images where variant_id = variant;
    end if;
    -- A replay after a lost response is a no-op if the same images are current.
    if images is not distinct from existing and not seed_general then continue; end if;
    if p_expected_version <> current_version then
      raise exception 'El producto cambió; vuelve a revisar la importación.' using errcode = 'PT409';
    end if;
    if variant is null or seed_general then
      delete from app.product_images where product_id = p_product_id;
      insert into app.product_images(product_id, position, media_id, framing)
        select p_product_id, (ordinal - 1)::smallint, id, 'full'
        from unnest(images) with ordinality as ordered(id, ordinal);
      seed_general := false;
    end if;
    if variant is not null and images is distinct from existing then
      delete from app.product_variant_images where variant_id = variant;
      insert into app.product_variant_images(variant_id, position, media_id)
        select variant, (ordinal - 1)::smallint, id from unnest(images) with ordinality as ordered(id, ordinal);
    end if;
    changed := true;
  end loop;
  if changed then
    update app.products set version = version + 1 where id = p_product_id returning version into current_version;
    perform private.catalog_flush_constraints();
  end if;
  return current_version;
end;
$$;

alter function api.admin_match_photo_names(text[]) owner to aro_catalog_admin_executor;
alter function api.admin_save_photo_galleries(uuid,bigint,jsonb) owner to aro_catalog_admin_executor;
revoke create on schema api from aro_catalog_admin_executor;
revoke all on function api.admin_match_photo_names(text[]), api.admin_save_photo_galleries(uuid,bigint,jsonb)
  from public, anon, authenticated, service_role;
grant execute on function api.admin_match_photo_names(text[]), api.admin_save_photo_galleries(uuid,bigint,jsonb)
  to authenticated;

-- Enrich only the requested detail. Home, listings, recommendations, cart
-- and checkout stay on the existing product projection.
create function private.catalog_photo_detail(p_id uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select doc || case when photos.galleries is null then '{}'::jsonb else
    jsonb_build_object('detail', (doc->'detail') || jsonb_build_object('variantGalleries', photos.galleries),
      'mediaAssets', (doc->'mediaAssets') || photos.assets) end
  from (select private.catalog_product_document(p_id) doc) original
  cross join lateral (
    with images as materialized (
      select i.variant_id, i.position, i.media_id, private.media_source(m.storage_kind,m.object_key) src
      from app.product_variants v join app.product_variant_images i on i.variant_id = v.id
      join app.media_assets m on m.id = i.media_id and m.status = 'ready'
      where v.product_id = p_id and v.active and original.doc is not null
    )
    select (select jsonb_object_agg(variant_id::text, gallery) from (
        select variant_id, jsonb_agg(jsonb_build_object('image', src,
          'alt', original.doc->'product'->>'name' || ' · ' || (position + 1)::text, 'framing', 'full')
          order by position) gallery from images group by variant_id
      ) groups) galleries,
      (select jsonb_agg(private.media_document(media_id)) from (select distinct media_id from images) assets) assets
  ) photos;
$$;
revoke all on function private.catalog_photo_detail(uuid) from public, anon, authenticated, service_role;
grant execute on function private.catalog_photo_detail(uuid) to aro_api_executor;
do $migration$
declare definition text; expanded text;
begin
  definition := pg_catalog.pg_get_functiondef('api.catalog_product_context(text)'::regprocedure);
  expanded := replace(definition, '''record'',(select private.catalog_product_document(s.id) from source s)',
    '''record'',(select private.catalog_photo_detail(s.id) from source s)');
  if definition = expanded then raise exception 'Unexpected product detail definition'; end if;
  execute expanded;
end;
$migration$;
