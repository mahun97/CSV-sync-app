import { PRODUCT_METAFIELDS, VARIANT_METAFIELDS, num, computeLabels } from "./productFields";

const NS = "custom";

async function gql(admin, query, variables = {}) {
  const res = await admin.graphql(query, { variables });
  const json = await res.json();
  if (json.errors) throw new Error(JSON.stringify(json.errors));
  return json.data;
}

const pmAliases = PRODUCT_METAFIELDS.map((f) => `m_${f.key}: metafield(namespace: "${NS}", key: "${f.key}") { value }`).join("\n");
const vmAliases = [...VARIANT_METAFIELDS.map((f) => f.key), "pricing", "pricing_premium", "pricing_customer"]
  .map((k) => `m_${k}: metafield(namespace: "${NS}", key: "${k}") { value }`)
  .join("\n");

const PRODUCT_QUERY = `
  query ($id: ID!) {
    product(id: $id) {
      id title handle vendor productType status tags descriptionHtml onlineStorePreviewUrl onlineStoreUrl updatedAt
      seo { title description }
      options { name values }
      media(first: 20) { nodes { ... on MediaImage { id image { url altText } } } }
      ${pmAliases}
      variants(first: 50) {
        nodes {
          id title sku barcode price compareAtPrice
          selectedOptions { name value }
          media(first: 1) { nodes { id } }
          inventoryItem {
            id
            unitCost { amount }
            measurement { weight { value unit } }
            inventoryLevels(first: 5) { nodes { location { id name } quantities(names: ["available"]) { quantity } } }
          }
          ${vmAliases}
        }
      }
    }
    locations(first: 10) { nodes { id name isActive } }
  }
`;

const toGrams = (w) => {
  if (!w || !w.value) return "";
  const f = { GRAMS: 1, KILOGRAMS: 1000, OUNCES: 28.3495, POUNDS: 453.592 }[w.unit] || 1;
  return String(Math.round(w.value * f));
};

const pickMeta = (node, fields) => Object.fromEntries(fields.map((k) => [k, node[`m_${k}`]?.value ?? ""]));

export async function loadLocations(admin) {
  const d = await gql(admin, `{ locations(first: 10) { nodes { id name isActive } } }`);
  return d.locations.nodes.filter((l) => l.isActive);
}

export async function loadProduct(admin, gid) {
  const d = await gql(admin, PRODUCT_QUERY, { id: gid });
  const p = d.product;
  if (!p) return null;
  const locations = d.locations.nodes.filter((l) => l.isActive);
  const mainLoc = locations[0]?.id;
  return {
    locations,
    product: {
      id: p.id,
      title: p.title,
      handle: p.handle,
      seoTitle: p.seo?.title || "",
      seoDescription: p.seo?.description || "",
      onlineStoreUrl: p.onlineStoreUrl,
      vendor: p.vendor,
      productType: p.productType,
      status: p.status,
      tags: (p.tags || []).join(", "),
      descriptionHtml: p.descriptionHtml || "",
      previewUrl: p.onlineStorePreviewUrl,
      updatedAt: p.updatedAt,
      options: p.options,
      optionName: p.options?.[0]?.name && p.options[0].name !== "Title" ? p.options[0].name : "Geschmack",
      images: p.media.nodes.filter((m) => m.image).map((m) => ({ id: m.id, url: m.image.url, alt: m.image.altText })),
      meta: pickMeta(p, PRODUCT_METAFIELDS.map((f) => f.key)),
      variants: p.variants.nodes.map((v) => {
        const meta = pickMeta(v, VARIANT_METAFIELDS.map((f) => f.key));
        let pricing = {};
        try { pricing = JSON.parse(v.m_pricing?.value || "{}"); } catch {}
        const level = v.inventoryItem.inventoryLevels.nodes.find((l) => l.location.id === mainLoc) || v.inventoryItem.inventoryLevels.nodes[0];
        return {
          id: v.id,
          title: v.title,
          selectedOptions: v.selectedOptions,
          sku: v.sku || "",
          barcode: v.barcode || "",
          // Verkaufspreis = Google-Preis aus custom.pricing (wie der Ein-Preis-Abgleich), sonst Shopify-Preis
          price: String(pricing.base_price_google ?? pricing.base_price ?? v.price ?? ""),
          shopPrice: v.price,
          compareAtPrice: v.compareAtPrice || "",
          cost: v.inventoryItem.unitCost?.amount ?? "",
          weight: toGrams(v.inventoryItem.measurement?.weight),
          imageId: v.media?.nodes?.[0]?.id || "",
          inventoryItemId: v.inventoryItem.id,
          stock: level?.quantities?.[0]?.quantity ?? "",
          stockLocationId: level?.location?.id || mainLoc,
          stockLocationName: level?.location?.name || "",
          meta,
          pricingRaw: { pricing: v.m_pricing?.value || "", premium: v.m_pricing_premium?.value || "", customer: v.m_pricing_customer?.value || "" },
        };
      }),
    },
  };
}

function metaValue(field, value) {
  if (field.key === "omnia_min" || field.key === "omnia_max" || field.key === "omnia_abschlag") return String(value ?? "").replace(",", ".").trim();
  if (field.kind === "bool" || field.type === "boolean") return value === true || value === "true" ? "true" : "false";
  if (field.kind === "flag10") return value === true || value === "true" || value === "1" ? "1" : "0";
  if (field.type === "number_integer") return String(parseInt(String(value).replace(",", "."), 10) || 0);
  if (field.type === "single_line_text_field") return String(value ?? "").replace(/\s*\n\s*/g, " ").trim();
  return String(value ?? "").trim();
}

function patchPricing(raw, price) {
  let p = {};
  try { p = JSON.parse(raw || "{}"); } catch {}
  const out = { ...p, base_price_google: price, base_price_idealo: price };
  if (out.base_price === undefined || out.base_price === null) out.base_price = price;
  if (p.tiered_price_google) out.tiered_price_google = { ...p.tiered_price_google, 1: price };
  if (p.tiered_price_idealo) out.tiered_price_idealo = { ...p.tiered_price_idealo, 1: price };
  return out;
}

// Baut metafieldsSet-Einträge + Löschungen für leere Felder
function collectMetafields(ownerId, fields, values, original = {}) {
  const set = [];
  const del = [];
  for (const f of fields) {
    const raw = values?.[f.key];
    if (raw === undefined) continue;
    const empty = raw === "" || raw === null;
    if (empty && f.kind !== "bool" && f.kind !== "flag10") {
      if (original[f.key]) del.push({ ownerId, namespace: NS, key: f.key });
      continue;
    }
    const value = metaValue(f, raw);
    if (String(original[f.key] ?? "") === value) continue;
    set.push({ ownerId, namespace: NS, key: f.key, type: f.type, value });
  }
  return { set, del };
}

async function flushMetafields(admin, set, del, errors) {
  for (let i = 0; i < set.length; i += 25) {
    const d = await gql(admin, `mutation ($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { userErrors { field message } } }`, { m: set.slice(i, i + 25) });
    errors.push(...d.metafieldsSet.userErrors.map((e) => `Metafeld: ${e.message}`));
  }
  if (del.length) {
    const d = await gql(admin, `mutation ($m: [MetafieldIdentifierInput!]!) { metafieldsDelete(metafields: $m) { userErrors { field message } } }`, { m: del });
    errors.push(...d.metafieldsDelete.userErrors.map((e) => `Metafeld löschen: ${e.message}`));
  }
}

async function setStock(admin, items, errors) {
  if (!items.length) return;
  const d = await gql(
    admin,
    `mutation ($input: InventorySetQuantitiesInput!) { inventorySetQuantities(input: $input) { userErrors { field message } } }`,
    { input: { name: "available", reason: "correction", ignoreCompareQuantity: true, quantities: items } },
  );
  errors.push(...d.inventorySetQuantities.userErrors.map((e) => `Bestand: ${e.message}`));
}

async function addImages(admin, productId, urls, errors) {
  const media = urls.filter((u) => /^https?:\/\//.test(u)).map((u) => ({ originalSource: u, mediaContentType: "IMAGE" }));
  if (!media.length) return;
  const d = await gql(
    admin,
    `mutation ($id: ID!, $media: [CreateMediaInput!]!) { productCreateMedia(productId: $id, media: $media) { mediaUserErrors { message } } }`,
    { id: productId, media },
  );
  errors.push(...d.productCreateMedia.mediaUserErrors.map((e) => `Bild: ${e.message}`));
}

function variantCreateInput(v, optionName, locationId) {
  const price = num(v.price) ?? 0;
  const pricing = JSON.stringify({ base_price: price, base_price_google: price, base_price_idealo: price });
  const meta = VARIANT_METAFIELDS.map((f) => {
    let raw = v.meta?.[f.key];
    if (f.key === "omnia" && !raw) raw = v.sku;
    if ((f.key === "aussenlager" || f.key === "melde") && (raw === "" || raw === undefined)) raw = "0";
    if (raw === "" || raw === undefined || raw === null) return null;
    return { namespace: NS, key: f.key, type: f.type, value: metaValue(f, raw) };
  }).filter(Boolean);
  meta.push(
    { namespace: NS, key: "pricing", type: "json", value: pricing },
    { namespace: NS, key: "pricing_premium", type: "json", value: pricing },
    { namespace: NS, key: "pricing_customer", type: "json", value: pricing },
    { namespace: NS, key: "google_export", type: "boolean", value: "true" },
  );
  const input = {
    optionValues: [{ optionName, name: (v.option || "").trim() || "Default Title" }],
    price: price.toFixed(2),
    barcode: v.barcode || null,
    inventoryItem: {
      sku: v.sku || null,
      tracked: true,
      ...(num(v.cost) !== null ? { cost: num(v.cost) } : {}),
      ...(num(v.weight) ? { measurement: { weight: { value: num(v.weight), unit: "GRAMS" } } } : {}),
    },
    metafields: meta,
  };
  if (num(v.compareAtPrice)) input.compareAtPrice = num(v.compareAtPrice).toFixed(2);
  if (locationId && v.stock !== "" && v.stock !== undefined && v.stock !== null) {
    input.inventoryQuantities = [{ locationId, availableQuantity: parseInt(v.stock, 10) || 0 }];
  }
  return input;
}

async function applyMedia(admin, productId, media, originalImages, errors) {
  if (!media) return;
  const keepIds = new Set(media.filter((m) => m.kind === "existing").map((m) => m.id));
  const removed = (originalImages || []).filter((i) => !keepIds.has(i.id)).map((i) => i.id);
  if (removed.length) {
    const d = await gql(admin, `mutation ($p: ID!, $m: [ID!]!) { productDeleteMedia(productId: $p, mediaIds: $m) { mediaUserErrors { message } } }`, { p: productId, m: removed });
    errors.push(...d.productDeleteMedia.mediaUserErrors.map((e) => `Bild löschen: ${e.message}`));
  }
  const fresh = media.filter((m) => m.kind === "new" && m.resourceUrl);
  let created = [];
  if (fresh.length) {
    const d = await gql(
      admin,
      `mutation ($id: ID!, $media: [CreateMediaInput!]!) { productCreateMedia(productId: $id, media: $media) { media { id } mediaUserErrors { message } } }`,
      { id: productId, media: fresh.map((m) => ({ originalSource: m.resourceUrl, mediaContentType: "IMAGE" })) },
    );
    errors.push(...d.productCreateMedia.mediaUserErrors.map((e) => `Bild: ${e.message}`));
    created = d.productCreateMedia.media || [];
  }
  // Reihenfolge wie in der Oberfläche (Hauptbild zuerst)
  const newIdByKey = Object.fromEntries(fresh.map((m, i) => [m.key, created[i]?.id]));
  const ordered = media.map((m) => (m.kind === "existing" ? m.id : newIdByKey[m.key])).filter(Boolean);
  const origOrder = (originalImages || []).map((i) => i.id).filter((id) => keepIds.has(id));
  const changed = ordered.some((id, i) => id !== origOrder[i]) && ordered.length > 1;
  if (changed) {
    const moves = ordered.map((id, i) => ({ id, newPosition: String(i) }));
    const d = await gql(admin, `mutation ($id: ID!, $moves: [MoveInput!]!) { productReorderMedia(id: $id, moves: $moves) { mediaUserErrors { message } } }`, { id: productId, moves });
    errors.push(...d.productReorderMedia.mediaUserErrors.map((e) => `Bildreihenfolge: ${e.message}`));
  }
}

export async function saveProduct(admin, data, original, locationId) {
  const errors = [];
  const pid = data.id;

  // Google-Labels automatisch
  data.meta = { ...data.meta, ...computeLabels(data.variants, data.meta) };

  const up = await gql(
    admin,
    `mutation ($p: ProductUpdateInput!) { productUpdate(product: $p) { userErrors { field message } } }`,
    {
      p: {
        id: pid,
        title: data.title,
        vendor: data.vendor,
        productType: data.productType,
        status: data.status,
        tags: String(data.tags || "").split(",").map((t) => t.trim()).filter(Boolean),
        descriptionHtml: data.descriptionHtml,
        ...(data.handle && data.handle !== original?.handle ? { handle: data.handle, redirectNewHandle: true } : {}),
        seo: { title: data.seoTitle || null, description: data.seoDescription || null },
      },
    },
  );
  errors.push(...up.productUpdate.userErrors.map((e) => e.message));

  const origVariants = Object.fromEntries((original?.variants || []).map((v) => [v.id, v]));
  const bulk = [];
  const set = [];
  const del = [];
  const stock = [];

  const pm = collectMetafields(pid, PRODUCT_METAFIELDS, data.meta, original?.meta);
  set.push(...pm.set);
  del.push(...pm.del);

  // gelöschte Varianten
  const keptIds = new Set(data.variants.filter((v) => v.id).map((v) => v.id));
  const removedVariants = (original?.variants || []).filter((v) => !keptIds.has(v.id)).map((v) => v.id);
  if (removedVariants.length) {
    const d = await gql(admin, `mutation ($p: ID!, $v: [ID!]!) { productVariantsBulkDelete(productId: $p, variantsIds: $v) { userErrors { message } } }`, { p: pid, v: removedVariants });
    errors.push(...d.productVariantsBulkDelete.userErrors.map((e) => `Variante löschen: ${e.message}`));
  }

  // neue Varianten
  const fresh = data.variants.filter((v) => !v.id);
  if (fresh.length) {
    const optionName = original?.optionName || data.optionName || "Geschmack";
    const d = await gql(
      admin,
      `mutation ($p: ID!, $v: [ProductVariantsBulkInput!]!) { productVariantsBulkCreate(productId: $p, variants: $v, strategy: DEFAULT) { userErrors { field message } } }`,
      { p: pid, v: fresh.map((v) => variantCreateInput(v, optionName, locationId)) },
    );
    errors.push(...d.productVariantsBulkCreate.userErrors.map((e) => `Neue Variante: ${e.message}`));
  }

  for (const v of data.variants.filter((x) => x.id)) {
    const o = origVariants[v.id] || {};
    const price = num(v.price);
    const input = { id: v.id };
    if (v.barcode !== o.barcode) input.barcode = v.barcode;
    if (price !== null) input.price = price.toFixed(2);
    input.compareAtPrice = num(v.compareAtPrice) ? num(v.compareAtPrice).toFixed(2) : null;
    const inv = {};
    if (v.sku !== o.sku) inv.sku = v.sku;
    if (num(v.cost) !== null && num(v.cost) !== num(o.cost)) inv.cost = num(v.cost);
    if (num(v.weight) !== null && num(v.weight) !== num(o.weight)) inv.measurement = { weight: { value: num(v.weight), unit: "GRAMS" } };
    if (Object.keys(inv).length) input.inventoryItem = inv;
    bulk.push(input);

    const vm = collectMetafields(v.id, VARIANT_METAFIELDS, v.meta, o.meta);
    set.push(...vm.set);
    del.push(...vm.del);

    if (price !== null && price !== num(o.price)) {
      for (const [key, raw] of [["pricing", o.pricingRaw?.pricing], ["pricing_premium", o.pricingRaw?.premium], ["pricing_customer", o.pricingRaw?.customer]]) {
        set.push({ ownerId: v.id, namespace: NS, key, type: "json", value: JSON.stringify(patchPricing(raw, price)) });
      }
    }
    if (v.stock !== "" && v.stock !== null && String(v.stock) !== String(o.stock) && v.stockLocationId) {
      stock.push({ inventoryItemId: o.inventoryItemId, locationId: v.stockLocationId, quantity: parseInt(v.stock, 10) || 0 });
    }
  }

  if (bulk.length) {
    const d = await gql(
      admin,
      `mutation ($pid: ID!, $v: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $pid, variants: $v) { userErrors { field message } } }`,
      { pid, v: bulk },
    );
    errors.push(...d.productVariantsBulkUpdate.userErrors.map((e) => `Variante: ${e.message}`));
  }
  await flushMetafields(admin, set, del, errors);
  await setStock(admin, stock, errors);
  await applyMedia(admin, pid, data.media, original?.images, errors);

  // Bild je Geschmack (nur bereits gespeicherte Bilder)
  const detach = [];
  const append = [];
  for (const v of data.variants.filter((x) => x.id)) {
    const o = origVariants[v.id] || {};
    if ((v.imageId || "") === (o.imageId || "")) continue;
    if (o.imageId) detach.push({ variantId: v.id, mediaIds: [o.imageId] });
    if (v.imageId) append.push({ variantId: v.id, mediaIds: [v.imageId] });
  }
  if (detach.length) {
    const d = await gql(admin, `mutation ($p: ID!, $m: [ProductVariantDetachMediaInput!]!) { productVariantDetachMedia(productId: $p, variantMedia: $m) { userErrors { message } } }`, { p: pid, m: detach });
    errors.push(...d.productVariantDetachMedia.userErrors.map((e) => `Bild lösen: ${e.message}`));
  }
  if (append.length) {
    const d = await gql(admin, `mutation ($p: ID!, $m: [ProductVariantAppendMediaInput!]!) { productVariantAppendMedia(productId: $p, variantMedia: $m) { userErrors { message } } }`, { p: pid, m: append });
    errors.push(...d.productVariantAppendMedia.userErrors.map((e) => `Bild je Geschmack: ${e.message}`));
  }
  return { errors };
}

export async function createProduct(admin, data, locationId) {
  const errors = [];
  data.meta = { ...data.meta, ...computeLabels(data.variants, data.meta) };
  const optionName = (data.optionName || "").trim() || "Title";
  const single = data.variants.length === 1 && !data.variants[0].option?.trim();

  const productMeta = PRODUCT_METAFIELDS.map((f) => {
    const raw = data.meta?.[f.key];
    if ((raw === "" || raw === undefined) && f.kind !== "bool" && f.kind !== "flag10") return null;
    return { namespace: NS, key: f.key, type: f.type, value: metaValue(f, raw) };
  }).filter(Boolean);

  const variants = data.variants.map((v) => {
    const price = num(v.price) ?? 0;
    const pricing = JSON.stringify({ base_price: price, base_price_google: price, base_price_idealo: price });
    const meta = VARIANT_METAFIELDS.map((f) => {
      let raw = v.meta?.[f.key];
      if (f.key === "omnia" && !raw) raw = v.sku;
      if ((f.key === "aussenlager" || f.key === "melde") && (raw === "" || raw === undefined)) raw = "0";
      if (raw === "" || raw === undefined) return null;
      return { namespace: NS, key: f.key, type: f.type, value: metaValue(f, raw) };
    }).filter(Boolean);
    meta.push(
      { namespace: NS, key: "pricing", type: "json", value: pricing },
      { namespace: NS, key: "pricing_premium", type: "json", value: pricing },
      { namespace: NS, key: "pricing_customer", type: "json", value: pricing },
      { namespace: NS, key: "google_export", type: "boolean", value: "true" },
    );
    const input = {
      optionValues: [{ optionName, name: single ? "Default Title" : v.option.trim() }],
      price: price.toFixed(2),
      barcode: v.barcode || null,
      inventoryItem: {
        sku: v.sku || null,
        tracked: true,
        ...(num(v.cost) !== null ? { cost: num(v.cost) } : {}),
        ...(num(v.weight) ? { measurement: { weight: { value: num(v.weight), unit: "GRAMS" } } } : {}),
      },
      metafields: meta,
    };
    if (num(v.compareAtPrice)) input.compareAtPrice = num(v.compareAtPrice).toFixed(2);
    if (locationId && v.stock !== "" && v.stock !== undefined) {
      input.inventoryQuantities = [{ locationId, name: "available", quantity: parseInt(v.stock, 10) || 0 }];
    }
    return input;
  });

  const d = await gql(
    admin,
    `mutation ($input: ProductSetInput!) {
      productSet(synchronous: true, input: $input) { product { id } userErrors { field message } }
    }`,
    {
      input: {
        title: data.title,
        vendor: data.vendor,
        productType: data.productType,
        status: data.status || "DRAFT",
        tags: String(data.tags || "").split(",").map((t) => t.trim()).filter(Boolean),
        descriptionHtml: data.descriptionHtml,
        ...(data.handle ? { handle: data.handle } : {}),
        seo: { title: data.seoTitle || null, description: data.seoDescription || null },
        productOptions: [{ name: optionName, values: variants.map((v) => ({ name: v.optionValues[0].name })) }],
        variants,
        metafields: productMeta,
      },
    },
  );
  errors.push(...d.productSet.userErrors.map((e) => `${(e.field || []).join(".")}: ${e.message}`));
  const id = d.productSet.product?.id;
  if (id) await applyMedia(admin, id, data.media, [], errors);
  return { id, errors };
}

export async function resolveSkus(admin, skus) {
  const list = [...new Set(skus.map((x) => String(x || "").trim()).filter(Boolean))];
  if (!list.length) return {};
  const d = await gql(
    admin,
    `query ($q: String) { productVariants(first: 50, query: $q) { nodes { sku displayName product { id } } } }`,
    { q: list.map((x) => `sku:"${x.replace(/"/g, "")}"`).join(" OR ") },
  );
  return Object.fromEntries(d.productVariants.nodes.map((n) => [n.sku, { title: n.displayName, productId: n.product.id }]));
}
