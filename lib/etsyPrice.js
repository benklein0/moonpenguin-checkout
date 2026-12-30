// Looks up each cart item's live Etsy listing price. The browser's price is
// never used. Etsy is the source of truth.
//
// Website product ids are not always Etsy listing ids: older catalog entries
// kept small numeric ids (1, 3, 4, ...) and store the real listing in
// listingId. The hourly products.json on themoonpenguinshop.com is used only
// to map productId -> listingId. The charged amount comes from Etsy.
//
// Required Vercel env vars (names only; never commit the values):
//   ETSY_KEYSTRING       Etsy app keystring (ETSY_API_KEY is accepted too)
//   ETSY_SHARED_SECRET   Etsy app shared secret
// Etsy requires x-api-key as keystring:shared_secret.

const CATALOG_URL = 'https://themoonpenguinshop.com/products.json';
const ETSY_API = 'https://api.etsy.com/v3/application';
const SHOP_NAME = 'TheMoonPenguinShop';
const LOOKUP_TIMEOUT_MS = 8000;

const PRICE_UNAVAILABLE = {
  ok: false,
  status: 409,
  message: "We couldn't confirm the price just now. Please try again in a minute, or buy on Etsy.",
};

const ITEM_UNAVAILABLE = {
  ok: false,
  status: 409,
  message: 'Something in your cart is no longer available. Please remove it and try again.',
};

function decodeEntities(s) {
  return String(s || '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function etsyCredentials() {
  let keystring = String(process.env.ETSY_KEYSTRING || process.env.ETSY_API_KEY || '').trim();
  let secret = String(process.env.ETSY_SHARED_SECRET || '').trim();
  if (keystring.includes(':')) {
    const [key, maybeSecret] = keystring.split(':', 2);
    keystring = key.trim();
    if (!secret) secret = String(maybeSecret || '').trim();
  }
  if (!keystring || !secret) return null;
  return { keystring, secret };
}

// Etsy money is { amount, divisor, currency_code }. $35.00 is amount 3500,
// divisor 100. Stripe wants integer cents.
function etsyPriceToCents(price) {
  if (!price || typeof price !== 'object') return null;
  const amount = Number(price.amount);
  const divisor = Number(price.divisor);
  if (!Number.isFinite(amount) || !Number.isFinite(divisor) || divisor <= 0 || amount <= 0) return null;
  const currency = String(price.currency_code || '').toUpperCase();
  if (currency && currency !== 'USD') return null;
  const cents = Math.round((amount / divisor) * 100);
  return cents > 0 ? cents : null;
}

function listingImage(listing) {
  const images = Array.isArray(listing.images) ? listing.images.slice() : [];
  images.sort((a, b) => (a.rank || 0) - (b.rank || 0));
  const first = images[0] || {};
  return first.url_fullxfull || first.url_570xN || null;
}

function listingShopName(listing) {
  if (listing.shop && listing.shop.shop_name) return listing.shop.shop_name;
  return listing.shop_name || null;
}

async function fetchJson(url, headers) {
  const response = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
  });
  return response;
}

async function loadCatalogByProductId() {
  const response = await fetchJson(CATALOG_URL, { Accept: 'application/json' });
  if (!response.ok) {
    throw new Error(`catalog ${response.status}`);
  }
  const data = await response.json();
  const products = Array.isArray(data) ? data : data.products;
  if (!Array.isArray(products)) throw new Error('catalog shape');
  const byId = new Map();
  for (const product of products) {
    if (product && product.id != null) byId.set(String(product.id), product);
  }
  return byId;
}

async function fetchListing(listingId, credentials) {
  const url = `${ETSY_API}/listings/${encodeURIComponent(listingId)}?includes=Images,Shop`;
  const response = await fetchJson(url, {
    Accept: 'application/json',
    'x-api-key': `${credentials.keystring}:${credentials.secret}`,
  });
  if (response.status === 404) return { missing: true };
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`etsy ${response.status} ${detail.slice(0, 200)}`);
  }
  return { listing: await response.json() };
}

function soldOutResult(items, soldOut) {
  const names = soldOut.map(entry => {
    const title = entry.title || 'An item';
    return entry.available > 0 ? `${title} (only ${entry.available} left)` : `${title} (sold out)`;
  });
  return {
    ok: false,
    status: 409,
    soldOut: soldOut.map(entry => entry.productId),
    message: `Sorry, this just sold out: ${names.join('; ')}.`,
  };
}

// items: [{ productId, quantity }]
// On success, each item has title, image, unitAmount (cents), listingId.
async function lookupTrustedItems(items) {
  const credentials = etsyCredentials();
  if (!credentials) {
    console.error('Price lookup is off: ETSY_KEYSTRING / ETSY_SHARED_SECRET not set');
    return PRICE_UNAVAILABLE;
  }

  let catalog;
  try {
    catalog = await loadCatalogByProductId();
  } catch (err) {
    console.error('Catalog lookup failed:', err.message || err);
    return PRICE_UNAVAILABLE;
  }

  const trusted = [];
  const soldOut = [];

  for (const item of items) {
    const product = catalog.get(String(item.productId));
    if (!product) return ITEM_UNAVAILABLE;

    const listingId = product.listingId != null ? String(product.listingId) : String(product.id);
    if (!/^\d+$/.test(listingId)) return ITEM_UNAVAILABLE;

    let fetched;
    try {
      fetched = await fetchListing(listingId, credentials);
    } catch (err) {
      console.error('Etsy listing lookup failed:', err.message || err);
      return PRICE_UNAVAILABLE;
    }
    if (fetched.missing || !fetched.listing) return ITEM_UNAVAILABLE;

    const listing = fetched.listing;
    const shopName = listingShopName(listing);
    if (shopName && shopName.toLowerCase() !== SHOP_NAME.toLowerCase()) {
      return ITEM_UNAVAILABLE;
    }
    if (listing.listing_id != null && String(listing.listing_id) !== listingId) {
      return PRICE_UNAVAILABLE;
    }

    const unitAmount = etsyPriceToCents(listing.price);
    if (unitAmount == null) {
      console.error('Etsy listing price missing or not USD:', listingId);
      return PRICE_UNAVAILABLE;
    }

    const title = decodeEntities(listing.title) || product.title || 'Item';
    const available = listing.state === 'active' ? Number(listing.quantity) || 0 : 0;
    if (available < item.quantity) {
      soldOut.push({ productId: item.productId, title, available });
    }

    trusted.push({
      productId: item.productId,
      quantity: item.quantity,
      listingId,
      title,
      image: listingImage(listing) || (Array.isArray(product.images) ? product.images[0] : null),
      unitAmount,
    });
  }

  if (soldOut.length) return soldOutResult(items, soldOut);
  return { ok: true, items: trusted };
}

module.exports = {
  lookupTrustedItems,
  etsyPriceToCents,
  etsyCredentials,
  decodeEntities,
  CATALOG_URL,
};
