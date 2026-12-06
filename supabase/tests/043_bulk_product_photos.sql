begin;
do $$ begin
  if current_setting('aroma.test_mode', true) is distinct from 'local-fixture' then
    raise exception 'Use only the isolated SQL runner';
  end if;
end $$;

create schema aroma_photos_test;
grant usage on schema aroma_photos_test to anon, authenticated;
create function aroma_photos_test.ok(value boolean, label text) returns text language plpgsql as $$
begin
  if value is distinct from true then raise exception 'FAIL: %', label; end if;
  return 'PASS: ' || label;
end $$;
create function aroma_photos_test.error(statement text, expected text, label text) returns text language plpgsql as $$
declare actual text;
begin
  begin execute statement; exception when others then get stacked diagnostics actual = returned_sqlstate; end;
  return aroma_photos_test.ok(actual = expected, label || ' (SQLSTATE ' || coalesce(actual, 'success') || ')');
end $$;
create function aroma_photos_test.source(n integer) returns text language sql immutable as $$
  select '/media/public/dynamic/aa430000-0000-4000-8000-00000000000' || n::text || '/' || repeat('a', 64)
    || case when n <= 3 then '/800.webp' else '/960.webp' end;
$$;
create function aroma_photos_test.plan(variant uuid, photos integer[]) returns jsonb language sql as $$
  select jsonb_build_object('variantId', variant, 'images',
    (select jsonb_agg(aroma_photos_test.source(n) order by ordinal) from unnest(photos) with ordinality f(n, ordinal)));
$$;

insert into auth.users(id,email) values('aa431000-0000-4000-8000-000000000001','photos-sql@example.invalid');
insert into private.admin_memberships(user_id,active) values('aa431000-0000-4000-8000-000000000001',true);
insert into app.brands(id,name,slug) values('aa432000-0000-4000-8000-000000000001','SQL photo brand','sql-photo-brand');
insert into app.media_assets(id,storage_kind,object_key,mime_type,width,height,status,verified_at,operation_id,purpose,byte_size,sha256)
 select ('aa430000-0000-4000-8000-00000000000' || n)::uuid, 'r2',
   substr(aroma_photos_test.source(n), 8), 'image/webp', case when n <= 3 then 800 else 960 end,
   case when n <= 3 then 1000 else 1200 end, 'ready', now(), gen_random_uuid(),
   case when n <= 3 then 'product-gallery' else 'product-olfactory' end, 2000, repeat('a',64)
 from generate_series(1,5) n;
insert into app.media_renditions(asset_id,width,height,mime_type,byte_size,sha256,object_key)
 select id,width,height,mime_type,byte_size,sha256,object_key from app.media_assets
 where id::text like 'aa430000-0000-4000-8000-00000000000%';
insert into app.products(id,name,slug,brand_id,short_description,description,active,gender,product_type) values
 ('aa433000-0000-4000-8000-000000000001','Brisá SQL','brisa-sql','aa432000-0000-4000-8000-000000000001','Test','Test',true,'unisex','perfume'),
 ('aa433000-0000-4000-8000-000000000002','Brisa SQL','otra-brisa-sql',null,'Test','Test',false,null,'complemento');
insert into app.product_variants(id,product_id,ml,price_cents,stock,active,merchant_sku) values
 ('aa434000-0000-4000-8000-000000000001','aa433000-0000-4000-8000-000000000001',50,12000,3,true,'SQL-PHOTO-50');
insert into app.product_variants(id,product_id,label,price_cents,stock,active,merchant_sku) values
 ('aa434000-0000-4000-8000-000000000002','aa433000-0000-4000-8000-000000000002','Unidad',13000,3,true,'SQL-PHOTO-UNIT');
insert into app.product_images(product_id,position,media_id)
 values('aa433000-0000-4000-8000-000000000001',0,'aa430000-0000-4000-8000-000000000001');
set constraints all immediate;
set constraints all deferred;

set local role anon;
select aroma_photos_test.error('select api.admin_match_photo_names(array[''SQL-PHOTO-50''])', '42501', 'Anonymous lookup denied');
reset role;
select set_config('request.jwt.claims', '{"sub":"aa431000-0000-4000-8000-000000000001","aal":"aal1"}', true);
set local role authenticated;
select aroma_photos_test.error('select api.admin_match_photo_names(array[''SQL-PHOTO-50''])', '42501', 'Untrusted AAL1 lookup denied');
reset role;
select set_config('request.jwt.claims', '{"sub":"aa431000-0000-4000-8000-000000000001","aal":"aal2"}', true);
set local role authenticated;
select aroma_photos_test.ok(api.admin_match_photo_names(array['sql-photo-50','brisa_sql','otra-brisa-sql','missing']) #>> '{0,0,variantId}'
 = 'aa434000-0000-4000-8000-000000000001'
 and api.admin_match_photo_names(array['sql-photo-50']) #>> '{0,0,productType}' = 'perfume'
 and jsonb_array_length(api.admin_match_photo_names(array['brisa_sql'])->0)=2
 and api.admin_match_photo_names(array['otra-brisa-sql','missing']) #>> '{0,0,productId}'
 = 'aa433000-0000-4000-8000-000000000002'
 and api.admin_match_photo_names(array['missing'])->0 = '[]'::jsonb,
 'Exact SKU, ambiguous normalized name, exact slug and missing files are distinguishable');
select aroma_photos_test.ok(jsonb_array_length(api.admin_match_photo_names(
  array(select 'missing-' || n::text from generate_series(1,100) n)))=100,
  'One bounded lookup returns one result per filename key');
select aroma_photos_test.error($statement$
 select api.admin_save_photo_galleries('aa433000-0000-4000-8000-000000000001',1,
   jsonb_build_array(aroma_photos_test.plan(null,array[3]), aroma_photos_test.plan('aa434000-0000-4000-8000-000000000002',array[2])))
$statement$,'PT409','Foreign variant rolls back the entire product update');
select aroma_photos_test.ok(api.admin_save_photo_galleries('aa433000-0000-4000-8000-000000000001',1,
   jsonb_build_array(aroma_photos_test.plan('aa434000-0000-4000-8000-000000000001',array[2,3])))=2,
 'Variant photos commit in one write');
select aroma_photos_test.ok(api.admin_save_photo_galleries('aa433000-0000-4000-8000-000000000001',1,
   jsonb_build_array(aroma_photos_test.plan('aa434000-0000-4000-8000-000000000001',array[2,3])))=2,
 'A lost response can be retried without another mutation');
select aroma_photos_test.error($statement$
 select api.admin_save_photo_galleries('aa433000-0000-4000-8000-000000000001',1,
   jsonb_build_array(aroma_photos_test.plan(null,array[3])))
$statement$,'PT409','Stale writes do not replace a gallery');
select aroma_photos_test.error($statement$
 select api.admin_save_photo_galleries('aa433000-0000-4000-8000-000000000001',2,
   jsonb_build_array(aroma_photos_test.plan(null,array[3,3])))
$statement$,'22023','Duplicate asset rejected');
reset role;

set local role anon;
select aroma_photos_test.ok(api.catalog_product_context('brisa-sql') #>> '{record,detail,variantGalleries,aa434000-0000-4000-8000-000000000001,0,image}'
 = aroma_photos_test.source(2) and api.catalog_product_context('brisa-sql') #>> '{record,product,image}'
 = aroma_photos_test.source(1), 'Published detail receives ordered presentation photos and retains general cover');
select aroma_photos_test.ok(not (api.catalog_product('brisa-sql')->'detail'?'variantGalleries'),
 'Existing catalog projection stays unchanged');
reset role;
select aroma_photos_test.ok((select stock=3 and price_cents=12000 from app.product_variants where merchant_sku='SQL-PHOTO-50'),
 'Stock and prices unchanged');
select aroma_photos_test.ok(private.media_has_references('aa430000-0000-4000-8000-000000000002'),
 'Retention recognizes a variant-only asset');
set local role authenticated;
select aroma_photos_test.ok(api.admin_save_photo_galleries('aa433000-0000-4000-8000-000000000001',2,
   jsonb_build_array(aroma_photos_test.plan('aa434000-0000-4000-8000-000000000001',array[3])))=3,
 'Replacing a gallery atomically removes the previous references');
select aroma_photos_test.ok(api.admin_save_photo_galleries('aa433000-0000-4000-8000-000000000002',1,
   jsonb_build_array(aroma_photos_test.plan('aa434000-0000-4000-8000-000000000002',array[3])))=2,
 'First SKU gallery initializes a draft general gallery');
reset role;
select aroma_photos_test.ok((select not p.active and i.position=0 from app.products p
 join app.product_images i on i.product_id=p.id where p.id='aa433000-0000-4000-8000-000000000002'),
 'Importing photos does not publish the draft');
select aroma_photos_test.ok((select retire_after > now() + interval '23 hours'
 from app.media_assets where id='aa430000-0000-4000-8000-000000000002'), 'Unreferenced variant image gets the recovery window');

set local role authenticated;
select aroma_photos_test.ok(api.admin_save_photo_galleries('aa433000-0000-4000-8000-000000000001',3,
  jsonb_build_object('galleries', jsonb_build_array(aroma_photos_test.plan('aa434000-0000-4000-8000-000000000001',array[3,1])),
    'olfactoryImage', aroma_photos_test.source(4)))=4, 'Gallery and fifth perfume photo commit at the same version');
select aroma_photos_test.ok(api.admin_save_photo_galleries('aa433000-0000-4000-8000-000000000001',3,
  jsonb_build_object('galleries', jsonb_build_array(aroma_photos_test.plan('aa434000-0000-4000-8000-000000000001',array[3,1])),
    'olfactoryImage', aroma_photos_test.source(4)))=4, 'Retrying all photos after a lost response is a no-op');
select aroma_photos_test.error($statement$
 select api.admin_save_photo_galleries('aa433000-0000-4000-8000-000000000001',3,
   jsonb_build_object('galleries','[]'::jsonb,'olfactoryImage',aroma_photos_test.source(5)))
$statement$,'PT409','A stale batch cannot replace the shared olfactory photo');
select aroma_photos_test.error($statement$
 select api.admin_save_photo_galleries('aa433000-0000-4000-8000-000000000002',2,
   jsonb_build_object('galleries','[]'::jsonb,'olfactoryImage',aroma_photos_test.source(4)))
$statement$,'22023','An accessory cannot receive an olfactory photo');
select aroma_photos_test.error($statement$
 select api.admin_save_photo_galleries('aa433000-0000-4000-8000-000000000001',4,
   jsonb_build_object('galleries',jsonb_build_array(aroma_photos_test.plan(null,array[3])), 'olfactoryImage',aroma_photos_test.source(3)))
$statement$,'22023','An undersized olfactory photo prevents any gallery update');
reset role;
set local role anon;
select aroma_photos_test.ok(api.catalog_product_context('brisa-sql') #>> '{record,detail,olfactoryImage}'
 = aroma_photos_test.source(4) and api.catalog_product_context('brisa-sql') #>> '{record,product,image}'
 = aroma_photos_test.source(1), 'The published product shows the fifth photo separately without replacing its cover');
reset role;
rollback;
