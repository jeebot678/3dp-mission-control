/**
 * Listings API — Create product listings on Etsy, eBay, and Medusa.
 *
 * Accepts a unified product object and translates it to each platform's
 * API format. Also provides helpers for fetching platform-specific data
 * (shipping profiles, shop sections, categories, sales channels).
 */

const tokenManager = require('./token-manager');

// ---------------------------------------------------------------------------
// eBay defaults — used when form doesn't override
// ---------------------------------------------------------------------------

const EBAY_DEFAULTS = {
  categoryId: '38583',         // Video Game Merchandise
  conditionId: '1000',         // New
  listingDuration: 'GTC',
  country: 'US',
  currency: 'USD',
  dispatchTimeMax: '6',        // business days
  postalCode: process.env.EBAY_POSTAL_CODE || '',
  // Shipping defaults
  packageDepth: '6',
  packageLength: '16',
  packageWidth: '6',
  weightMajor: '0',
  weightMinor: '8',
};

// ---------------------------------------------------------------------------
// XML helpers (eBay Trading API)
// ---------------------------------------------------------------------------

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function getItemSpecifics(title, game, customSpecifics) {
  const specifics = {};

  // Auto-detect from game/title
  const check = (game || title || '').toLowerCase();
  if (check.includes('portal') || check.includes('aperture') || check.includes('companion cube')) {
    specifics['Video Game Series'] = 'Portal';
    specifics['Video Game Name'] = 'Portal 2';
  } else if (check.includes('counter') || check.includes('cs2') || check.includes('csgo')) {
    specifics['Video Game Series'] = 'Counter-Strike';
    specifics['Video Game Name'] = 'Counter-Strike 2';
  } else if (check.includes('valve') || check.includes('half-life')) {
    specifics['Video Game Series'] = 'Valve';
    specifics['Video Game Name'] = 'Multiple Valve Games';
  } else if (check.includes('gmod') || check.includes("garry")) {
    specifics['Video Game Series'] = 'Valve';
    specifics['Video Game Name'] = "Garry's Mod";
  } else {
    specifics['Video Game Series'] = 'Team Fortress';
    specifics['Video Game Name'] = 'Team Fortress 2';
  }

  specifics['Country of Origin'] = 'United States';

  // Merge any user-provided custom specifics (override auto-detected)
  if (customSpecifics) {
    for (const [k, v] of Object.entries(customSpecifics)) {
      if (v) specifics[k] = v;
    }
  }

  return specifics;
}

function truncateTitle(title, max = 80) {
  if (title.length <= max) return title;
  const truncated = title.substring(0, max - 3);
  const lastSpace = truncated.lastIndexOf(' ');
  return (lastSpace > max * 0.6 ? truncated.substring(0, lastSpace) : truncated) + '...';
}

// ---------------------------------------------------------------------------
// Etsy — Create Draft Listing
// ---------------------------------------------------------------------------

async function createEtsyListing(product) {
  const { shopId, accessToken, apiKey } = tokenManager.getEtsyCredentials();

  const body = {
    title: product.title,
    description: product.description || '',
    price: parseFloat(product.price),
    quantity: parseInt(product.quantity, 10),
    taxonomy_id: parseInt(product.taxonomy_id, 10),
    shipping_profile_id: parseInt(product.shipping_profile_id, 10),

    // Required fields with sensible defaults
    who_made: product.who_made || 'collective',
    when_made: product.when_made || 'made_to_order',
    type: product.listing_type || 'physical',
    is_supply: product.is_supply === true,

    // Processing time
    processing_min: parseInt(product.processing_min, 10) || 1,
    processing_max: parseInt(product.processing_max, 10) || 6,

    // Auto-renew (default true to match existing listings)
    should_auto_renew: product.should_auto_renew !== false,
  };

  // Tags — Etsy allows up to 13
  if (product.tags && product.tags.length > 0) {
    body.tags = product.tags.slice(0, 13);
  }

  // Materials
  if (product.materials && product.materials.length > 0) {
    body.materials = product.materials.slice(0, 13);
  }

  // Shop section
  if (product.etsy_shop_section_id) {
    body.shop_section_id = parseInt(product.etsy_shop_section_id, 10);
  }

  // Personalization
  if (product.is_personalizable) {
    body.is_personalizable = true;
    body.personalization_is_required = product.personalization_is_required || false;
    if (product.personalization_char_count_max) {
      body.personalization_char_count_max = parseInt(product.personalization_char_count_max, 10);
    }
    if (product.personalization_instructions) {
      body.personalization_instructions = product.personalization_instructions;
    }
  }

  // Publish state — "draft" or "active"
  if (product.etsy_state) {
    body.state = product.etsy_state;
  }

  const resp = await fetch(
    `https://openapi.etsy.com/v3/application/shops/${shopId}/listings`,
    {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    }
  );

  const data = await resp.json();

  if (!resp.ok) {
    throw new Error(`Etsy API error ${resp.status}: ${data.error || JSON.stringify(data)}`);
  }

  const listingId = data.listing_id;

  // Set SKU via inventory update if provided
  if (product.sku && listingId) {
    try {
      await setEtsyListingSku(shopId, listingId, product.sku, product.price, product.quantity, apiKey, accessToken);
    } catch (e) {
      console.error('Warning: failed to set Etsy SKU:', e.message);
    }
  }

  // Upload images if URLs are provided
  if (product.image_urls && product.image_urls.length > 0 && listingId) {
    for (let i = 0; i < product.image_urls.length; i++) {
      try {
        await uploadEtsyImageFromUrl(shopId, listingId, product.image_urls[i], i + 1, apiKey, accessToken);
      } catch (e) {
        console.error(`Warning: failed to upload Etsy image ${i + 1}:`, e.message);
      }
    }
  }

  return { platform: 'etsy', success: true, listingId, url: `https://www.etsy.com/listing/${listingId}` };
}

async function setEtsyListingSku(shopId, listingId, sku, price, quantity, apiKey, accessToken) {
  const inventoryBody = {
    products: [
      {
        sku: sku,
        offerings: [
          {
            price: parseFloat(price),
            quantity: parseInt(quantity, 10),
            is_enabled: true,
          },
        ],
      },
    ],
  };

  const resp = await fetch(
    `https://openapi.etsy.com/v3/application/listings/${listingId}/inventory`,
    {
      method: 'PUT',
      headers: {
        'x-api-key': apiKey,
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(inventoryBody),
    }
  );

  if (!resp.ok) {
    const data = await resp.json();
    throw new Error(`${resp.status}: ${data.error || JSON.stringify(data)}`);
  }
}

async function uploadEtsyImageFromUrl(shopId, listingId, imageUrl, rank, apiKey, accessToken) {
  const imgResp = await fetch(imageUrl);
  if (!imgResp.ok) throw new Error(`Failed to download image: ${imgResp.status}`);
  const imgBuffer = Buffer.from(await imgResp.arrayBuffer());

  const urlPath = new URL(imageUrl).pathname;
  const filename = urlPath.split('/').pop() || `image_${rank}.jpg`;

  const boundary = '----FormBoundary' + Date.now().toString(36);
  const parts = [];
  parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="rank"\r\n\r\n${rank}`);
  parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${filename}"\r\nContent-Type: image/jpeg\r\n\r\n`);

  const header = Buffer.from(parts.join('\r\n') + '\r\n', 'utf8');
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const body = Buffer.concat([header, imgBuffer, footer]);

  const resp = await fetch(
    `https://openapi.etsy.com/v3/application/shops/${shopId}/listings/${listingId}/images`,
    {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      },
      body,
    }
  );

  if (!resp.ok) {
    const data = await resp.json();
    throw new Error(`${resp.status}: ${data.error || JSON.stringify(data)}`);
  }
}

// ---------------------------------------------------------------------------
// eBay — AddFixedPriceItem (Trading API)
// ---------------------------------------------------------------------------

async function createEbayListing(product) {
  const { accessToken } = tokenManager.getEbayCredentials();

  const title = truncateTitle(product.title);
  const description = product.description || '';
  const descHtml = description
    .split('\n\n')
    .map(p => `<p>${p.replace(/\n/g, '<br>')}</p>`)
    .join('');

  // Item specifics — auto-detect from game + merge custom ones
  const customSpecifics = {};
  if (product.ebay_item_specifics) {
    for (const spec of product.ebay_item_specifics) {
      if (spec.name && spec.value) customSpecifics[spec.name] = spec.value;
    }
  }
  const specifics = getItemSpecifics(product.title, product.game, customSpecifics);

  let specificsXml = '<ItemSpecifics>';
  for (const [name, value] of Object.entries(specifics)) {
    specificsXml += `<NameValueList><Name>${escapeXml(name)}</Name><Value>${escapeXml(value)}</Value></NameValueList>`;
  }
  specificsXml += '</ItemSpecifics>';

  // Images
  let pictureXml = '<PictureDetails>';
  for (const url of (product.image_urls || []).slice(0, 12)) {
    pictureXml += `<PictureURL>${escapeXml(url)}</PictureURL>`;
  }
  pictureXml += '</PictureDetails>';

  // Use form values or fall back to defaults
  if (!EBAY_DEFAULTS.postalCode) throw new Error('Set EBAY_POSTAL_CODE to your shipping-origin postal code before creating listings.');
  const categoryId = product.ebay_category_id || EBAY_DEFAULTS.categoryId;
  const conditionId = product.ebay_condition_id || EBAY_DEFAULTS.conditionId;
  const dispatchTime = product.ebay_dispatch_time || EBAY_DEFAULTS.dispatchTimeMax;
  const sku = product.sku || '';
  const quantity = Math.min(parseInt(product.quantity, 10) || 10, 100);

  // Package dimensions from form or defaults
  const pkgLength = product.ebay_pkg_length || EBAY_DEFAULTS.packageLength;
  const pkgWidth = product.ebay_pkg_width || EBAY_DEFAULTS.packageWidth;
  const pkgDepth = product.ebay_pkg_depth || EBAY_DEFAULTS.packageDepth;
  const weightLbs = product.ebay_weight_lbs || EBAY_DEFAULTS.weightMajor;
  const weightOz = product.ebay_weight_oz || EBAY_DEFAULTS.weightMinor;

  // Best offer
  const bestOfferXml = product.ebay_best_offer
    ? '<BestOfferDetails><BestOfferEnabled>true</BestOfferEnabled></BestOfferDetails>'
    : '';

  const xml = `<?xml version="1.0" encoding="utf-8"?>
<AddFixedPriceItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <Item>
    <Title>${escapeXml(title)}</Title>
    <Description><![CDATA[${descHtml}]]></Description>
    <PrimaryCategory><CategoryID>${escapeXml(categoryId)}</CategoryID></PrimaryCategory>
    <StartPrice currencyID="${EBAY_DEFAULTS.currency}">${product.price}</StartPrice>
    <ConditionID>${escapeXml(conditionId)}</ConditionID>
    <Country>${EBAY_DEFAULTS.country}</Country>
    <Currency>${EBAY_DEFAULTS.currency}</Currency>
    <DispatchTimeMax>${escapeXml(dispatchTime)}</DispatchTimeMax>
    <ListingDuration>${EBAY_DEFAULTS.listingDuration}</ListingDuration>
    <ListingType>FixedPriceItem</ListingType>
    <PostalCode>${EBAY_DEFAULTS.postalCode}</PostalCode>
    <Quantity>${quantity}</Quantity>
    <SKU>${escapeXml(sku)}</SKU>
    ${pictureXml}
    ${specificsXml}
    ${bestOfferXml}
    <ReturnPolicy>
      <RefundOption>MoneyBackOrReplacement</RefundOption>
      <ReturnsWithinOption>Days_30</ReturnsWithinOption>
      <ReturnsAcceptedOption>ReturnsAccepted</ReturnsAcceptedOption>
      <ShippingCostPaidByOption>Buyer</ShippingCostPaidByOption>
      <InternationalReturnsAcceptedOption>ReturnsNotAccepted</InternationalReturnsAcceptedOption>
    </ReturnPolicy>
    <ShippingDetails>
      <ShippingType>Calculated</ShippingType>
      <CalculatedShippingRate>
        <PackageDepth unit="inches">${escapeXml(pkgDepth)}</PackageDepth>
        <PackageLength unit="inches">${escapeXml(pkgLength)}</PackageLength>
        <PackageWidth unit="inches">${escapeXml(pkgWidth)}</PackageWidth>
        <ShippingPackage>PackageThickEnvelope</ShippingPackage>
        <WeightMajor unit="lbs">${escapeXml(weightLbs)}</WeightMajor>
        <WeightMinor unit="oz">${escapeXml(weightOz)}</WeightMinor>
      </CalculatedShippingRate>
      <ShippingServiceOptions>
        <ShippingService>USPSParcel</ShippingService>
        <ShippingServicePriority>1</ShippingServicePriority>
        <FreeShipping>true</FreeShipping>
      </ShippingServiceOptions>
    </ShippingDetails>
  </Item>
</AddFixedPriceItemRequest>`;

  const resp = await fetch('https://api.ebay.com/ws/api.dll', {
    method: 'POST',
    headers: {
      'X-EBAY-API-SITEID': '0',
      'X-EBAY-API-COMPATIBILITY-LEVEL': '1225',
      'X-EBAY-API-CALL-NAME': 'AddFixedPriceItem',
      'X-EBAY-API-IAF-TOKEN': accessToken,
      'Content-Type': 'text/xml',
    },
    body: xml,
  });

  const respBody = await resp.text();
  const ack = respBody.match(/<Ack>(.*?)<\/Ack>/)?.[1];
  const itemId = respBody.match(/<ItemID>(.*?)<\/ItemID>/)?.[1];

  if (ack !== 'Success' && ack !== 'Warning') {
    const errorBlocks = respBody.match(/<Errors>[\s\S]*?<\/Errors>/g) || [];
    const errors = errorBlocks.map(block => {
      const shortMsg = block.match(/<ShortMessage>(.*?)<\/ShortMessage>/)?.[1];
      const longMsg = block.match(/<LongMessage>(.*?)<\/LongMessage>/)?.[1];
      return longMsg || shortMsg || 'Unknown error';
    });
    throw new Error(`eBay ${ack}: ${errors.join('; ')}`);
  }

  return { platform: 'ebay', success: true, itemId, url: `https://www.ebay.com/itm/${itemId}` };
}

// ---------------------------------------------------------------------------
// Medusa v2 — Admin Create Product
// ---------------------------------------------------------------------------

async function createMedusaListing(product) {
  const { baseUrl, authHeader } = tokenManager.getMedusaCredentials();

  const productBody = {
    title: product.title,
    description: product.description || '',
    status: 'published',
    options: [{ title: 'Default', values: ['Default'] }],
    variants: [
      {
        title: product.title,
        sku: product.sku || undefined,
        prices: [
          {
            amount: parseFloat(product.price),
            currency_code: 'usd',
          },
        ],
        options: { Default: 'Default' },
        manage_inventory: false,
      },
    ],
  };

  // Assign to category (required for storefront visibility)
  if (product.medusa_category_id) {
    productBody.categories = [{ id: product.medusa_category_id }];
  }

  // Assign to sales channel (required for storefront API visibility)
  if (product.medusa_sales_channel_id) {
    productBody.sales_channels = [{ id: product.medusa_sales_channel_id }];
  } else {
    try {
      const channels = await fetchMedusaSalesChannels();
      if (channels.length > 0) {
        const defaultChannel = channels.find(c => c.is_default) || channels[0];
        productBody.sales_channels = [{ id: defaultChannel.id }];
      }
    } catch (e) {
      console.error('Warning: could not fetch sales channels:', e.message);
    }
  }

  // Add images if provided
  if (product.image_urls && product.image_urls.length > 0) {
    productBody.images = product.image_urls.map(url => ({ url }));
    productBody.thumbnail = product.image_urls[0];
  }

  const resp = await fetch(`${baseUrl}/admin/products`, {
    method: 'POST',
    headers: {
      'Authorization': authHeader,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(productBody),
  });

  const data = await resp.json();

  if (!resp.ok) {
    throw new Error(`Medusa API error ${resp.status}: ${data.message || JSON.stringify(data)}`);
  }

  const medusaProduct = data.product;
  return {
    platform: 'medusa',
    success: true,
    productId: medusaProduct.id,
    url: `${baseUrl}/admin/products/${medusaProduct.id}`,
  };
}

// ---------------------------------------------------------------------------
// Unified create — posts to selected platforms
// ---------------------------------------------------------------------------

async function createListings(product, platforms) {
  const results = [];

  for (const platform of platforms) {
    try {
      let result;
      switch (platform) {
        case 'etsy':
          result = await createEtsyListing(product);
          break;
        case 'ebay':
          result = await createEbayListing(product);
          break;
        case 'medusa':
          result = await createMedusaListing(product);
          break;
        default:
          result = { platform, success: false, error: `Unknown platform: ${platform}` };
      }
      results.push(result);
    } catch (e) {
      results.push({ platform, success: false, error: e.message });
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// Helpers — Fetch platform data for form dropdowns
// ---------------------------------------------------------------------------

async function fetchEtsyShippingProfiles() {
  const { shopId, accessToken, apiKey } = tokenManager.getEtsyCredentials();
  const resp = await fetch(
    `https://openapi.etsy.com/v3/application/shops/${shopId}/shipping-profiles`,
    { headers: { 'x-api-key': apiKey, 'Authorization': `Bearer ${accessToken}` } }
  );
  if (!resp.ok) throw new Error(`Etsy shipping profiles error ${resp.status}`);
  const data = await resp.json();
  return (data.results || []).map(p => ({
    id: p.shipping_profile_id,
    title: p.title,
  }));
}

async function fetchEtsyShopSections() {
  const { shopId, accessToken, apiKey } = tokenManager.getEtsyCredentials();
  const resp = await fetch(
    `https://openapi.etsy.com/v3/application/shops/${shopId}/sections`,
    { headers: { 'x-api-key': apiKey, 'Authorization': `Bearer ${accessToken}` } }
  );
  if (!resp.ok) throw new Error(`Etsy shop sections error ${resp.status}`);
  const data = await resp.json();
  return (data.results || []).map(s => ({
    id: s.shop_section_id,
    title: s.title,
    rank: s.rank,
  }));
}

async function fetchEtsyTaxonomy() {
  const { apiKey } = tokenManager.getEtsyCredentials();
  const resp = await fetch(
    'https://openapi.etsy.com/v3/application/seller-taxonomy/nodes',
    { headers: { 'x-api-key': apiKey } }
  );
  if (!resp.ok) throw new Error(`Etsy taxonomy error ${resp.status}`);
  const data = await resp.json();
  return data.results || [];
}

async function fetchMedusaSalesChannels() {
  const { baseUrl, authHeader } = tokenManager.getMedusaCredentials();
  const resp = await fetch(`${baseUrl}/admin/sales-channels?limit=100`, {
    headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
  });
  if (!resp.ok) throw new Error(`Medusa sales channels error ${resp.status}`);
  const data = await resp.json();
  return (data.sales_channels || []).map(c => ({
    id: c.id, name: c.name, is_default: c.is_default || false,
  }));
}

async function fixMedusaProductChannels(salesChannelId) {
  const { baseUrl, authHeader } = tokenManager.getMedusaCredentials();

  if (!salesChannelId) {
    const channels = await fetchMedusaSalesChannels();
    const defaultChannel = channels.find(c => c.is_default) || channels[0];
    if (!defaultChannel) throw new Error('No sales channels found');
    salesChannelId = defaultChannel.id;
  }

  const resp = await fetch(`${baseUrl}/admin/products?limit=100&fields=+sales_channels.*`, {
    headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
  });
  if (!resp.ok) throw new Error(`Fetch products error ${resp.status}`);
  const data = await resp.json();
  const products = data.products || [];

  const needsFix = products.filter(p => {
    const channels = p.sales_channels || [];
    return !channels.some(sc => sc.id === salesChannelId);
  });

  const results = [];
  for (const p of needsFix) {
    try {
      const linkResp = await fetch(`${baseUrl}/admin/sales-channels/${salesChannelId}/products`, {
        method: 'POST',
        headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({ product_ids: [p.id] }),
      });
      results.push({ id: p.id, title: p.title, success: linkResp.ok, error: linkResp.ok ? undefined : await linkResp.text() });
    } catch (e) {
      results.push({ id: p.id, title: p.title, success: false, error: e.message });
    }
  }

  return { salesChannelId, totalProducts: products.length, fixed: needsFix.length, results };
}


async function fetchMedusaCategories() {
  const { baseUrl, authHeader } = tokenManager.getMedusaCredentials();
  const resp = await fetch(`${baseUrl}/admin/product-categories?limit=100`, {
    headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
  });
  if (!resp.ok) throw new Error(`Medusa categories error ${resp.status}`);
  const data = await resp.json();
  return (data.product_categories || []).map(c => ({
    id: c.id, name: c.name, handle: c.handle,
  }));
}

module.exports = {
  createListings,
  createEtsyListing,
  createEbayListing,
  createMedusaListing,
  fetchEtsyShippingProfiles,
  fetchEtsyShopSections,
  fetchEtsyTaxonomy,
  fetchMedusaCategories,
  fetchMedusaSalesChannels,
  fixMedusaProductChannels,
};
