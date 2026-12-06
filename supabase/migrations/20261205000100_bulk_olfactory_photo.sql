-- The fifth perfume photo belongs to the product, not to its presentation.
set local lock_timeout = '3s';
set local statement_timeout = '30s';

do $migration$
declare definition text; expanded text;
begin
  definition := pg_catalog.pg_get_functiondef('api.admin_match_photo_names(text[])'::regprocedure);
  expanded := replace(definition, '''productName'', p.name,',
    '''productName'', p.name, ''productType'', p.product_type,');
  if expanded = definition then raise exception 'Unexpected photo match definition'; end if;
  execute expanded;
end;
$migration$;

create or replace function api.admin_save_photo_galleries(p_product_id uuid, p_expected_version bigint, p_galleries jsonb)
returns bigint language plpgsql volatile security definer set search_path = '' as $$
declare
  current_version bigint;
  current_type text;
  current_olfactory uuid;
  next_olfactory uuid;
  olfactory_source text;
  olfactory_changed boolean := false;
  galleries jsonb;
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
    or pg_column_size(p_galleries) > 98304 then
    raise exception 'Revisa las galerías seleccionadas.' using errcode = '22023';
  end if;
  if jsonb_typeof(p_galleries) = 'object' then
    if p_galleries - 'galleries' - 'olfactoryImage' <> '{}'::jsonb
      or (p_galleries ? 'olfactoryImage' and jsonb_typeof(p_galleries->'olfactoryImage') <> 'string') then
      raise exception 'Revisa la imagen olfativa seleccionada.' using errcode = '22023';
    end if;
    galleries := p_galleries->'galleries';
    olfactory_source := p_galleries->>'olfactoryImage';
  else
    -- Keep the array accepted by versions of the admin already open.
    galleries := p_galleries;
  end if;
  if jsonb_typeof(galleries) is distinct from 'array' then
    raise exception 'Revisa las galerías seleccionadas.' using errcode = '22023';
  end if;
  if jsonb_array_length(galleries) not between (case when olfactory_source is null then 1 else 0 end) and 101 then
    raise exception 'Revisa las galerías seleccionadas.' using errcode = '22023';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(714482397);
  select version, product_type, olfactory_media_id into current_version, current_type, current_olfactory
    from app.products where id = p_product_id for update;
  if not found then raise exception 'El producto ya no está disponible.' using errcode = 'PT409'; end if;
  if olfactory_source is not null then
    if current_type <> 'perfume' or olfactory_source not like '/media/public/dynamic/%' then
      raise exception 'La imagen olfativa debe ser una foto verificada de un perfume.' using errcode = '22023';
    end if;
    next_olfactory := private.catalog_ready_image_for(olfactory_source, 'product-olfactory');
    olfactory_changed := next_olfactory is distinct from current_olfactory;
    if olfactory_changed and p_expected_version <> current_version then
      raise exception 'El producto cambió; vuelve a revisar la importación.' using errcode = 'PT409';
    end if;
  end if;

  if (select count(distinct coalesce(value->>'variantId', 'general')) from jsonb_array_elements(galleries))
    <> jsonb_array_length(galleries) then
    raise exception 'Hay galerías repetidas.' using errcode = '22023';
  end if;
  seed_general := not exists(select 1 from app.product_images where product_id = p_product_id)
    and not exists(select 1 from jsonb_array_elements(galleries) where value->>'variantId' is null);
  for entry in select value from jsonb_array_elements(galleries) loop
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

  if olfactory_changed then
    update app.products set olfactory_media_id = next_olfactory, version = version + 1
      where id = p_product_id returning version into current_version;
  elsif changed then
    update app.products set version = version + 1 where id = p_product_id returning version into current_version;
  end if;
  if olfactory_changed or changed then perform private.catalog_flush_constraints(); end if;
  return current_version;
end;
$$;

notify pgrst, 'reload schema';
