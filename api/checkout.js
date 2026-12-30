// api/checkout.js
// Vercel serverless function, creates a Stripe checkout session.
//
// Accepts two request body shapes:
//   New (cart):   { items: [{ title, price, image, productId, quantity }, ...] }
//   Legacy (single item, kept for backward compatibility with older callers
//   like test-checkout.html): { title, price, image, productId }
//
// The browser may still send title, price, and image. Checkout ignores those
// and charges the live Etsy listing price for each productId. See lib/etsyPrice.js.
// Set ETSY_KEYSTRING and ETSY_SHARED_SECRET in Vercel before this goes live.

const Stripe = require('stripe');
const { lookupTrustedItems } = require('../lib/etsyPrice');

const SUCCESS_URL = 'https://themoonpenguinshop.com/success.html';
const CANCEL_URL = 'https://themoonpenguinshop.com/shop.html';

const INTERNATIONAL_SHIPPING_COST = 2200; // $22.00 in cents

// US orders under $35 pay $6 shipping; $35 and up ships free. The site's cart
// (docs/cart.js in TheMoonPenguinShop) shows the same rule, so change both.
const US_SHIPPING_COST = 600;
const US_FREE_SHIPPING_MINIMUM = 3500;

// Sales tax requires Stripe Tax to be configured in the Stripe Dashboard first
// (origin address + tax registrations for wherever you have nexus). Until then,
// leave ENABLE_SALES_TAX unset/false so checkout keeps working normally.
const SALES_TAX_ENABLED = process.env.ENABLE_SALES_TAX === 'true';

let stripeClient;
function getStripe() {
  if (!stripeClient) stripeClient = Stripe(process.env.STRIPE_SECRET_KEY);
  return stripeClient;
}

function parseProductId(value) {
  const id = String(value == null ? '' : value).trim();
  return /^\d+$/.test(id) ? id : null;
}

function parseQuantity(value) {
  const quantity = parseInt(value, 10);
  return Number.isFinite(quantity) && quantity > 0 ? quantity : 1;
}

function normalizeItems(body) {
  if (Array.isArray(body.items) && body.items.length > 0) {
    return body.items.map(item => ({
      productId: parseProductId(item && item.productId),
      quantity: parseQuantity(item && item.quantity),
    }));
  }
  // Legacy single-item shape. Title and price from the browser are ignored.
  if (body.productId != null && body.productId !== '') {
    return [{
      productId: parseProductId(body.productId),
      quantity: 1,
    }];
  }
  return [];
}

// Etsy is the source of truth for stock. Before taking payment, ask the
// inventory app (Railway) whether every item is still for sale on Etsy right
// now. Set INVENTORY_URL and INVENTORY_API_KEY in Vercel to turn this on.
// Once on, if the check can't be done the sale is refused: better a retry
// than selling a piece that's already gone.
async function checkStock(items) {
  const url = process.env.INVENTORY_URL;
  const key = process.env.INVENTORY_API_KEY;
  if (!url || !key) {
    console.warn('Stock check is off: INVENTORY_URL / INVENTORY_API_KEY not set');
    return { ok: true };
  }
  const unavailable = { ok: false, message: "We couldn't confirm stock just now. Please try again in a minute, or buy on Etsy." };
  if (items.some(i => !/^\d+$/.test(String(i.productId)))) {
    return { ok: false, message: 'Something in your cart is no longer available. Please remove it and try again.' };
  }
  try {
    const r = await fetch(`${url.replace(/\/$/, '')}/api/stock-check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ items: items.map(i => ({ productId: i.productId, quantity: i.quantity })) }),
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) {
      console.error('Stock check failed:', r.status, await r.text());
      return unavailable;
    }
    const data = await r.json();
    if (data.ok) return { ok: true };
    const soldOut = data.items.filter(i => !i.ok);
    const names = soldOut.map(i => {
      const title = (items.find(x => String(x.productId) === String(i.productId)) || {}).title || 'An item';
      return i.available > 0 ? `${title} (only ${i.available} left)` : `${title} (sold out)`;
    });
    return {
      ok: false,
      soldOut: soldOut.map(i => i.productId),
      message: `Sorry, this just sold out: ${names.join("; ")}.`,
    };
  } catch (err) {
    console.error('Stock check error:', err);
    return unavailable;
  }
}

// Which platform sent the buyer, as reported by the site. It comes from the
// browser, so keep only short, plain values.
function cleanTag(value, fallback) {
  const tag = String(value || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40);
  return tag || fallback;
}

module.exports = async (req, res) => {
  // CORS headers
  res.setHeader('Access-Control-Allow-Origin', 'https://themoonpenguinshop.com');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const items = normalizeItems(req.body || {});

    if (items.length === 0) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    if (items.some(i => !i.productId)) {
      return res.status(409).json({
        error: 'Something in your cart is no longer available. Please remove it and try again.',
        soldOut: [],
      });
    }

    const priced = await lookupTrustedItems(items);
    if (!priced.ok) {
      return res.status(priced.status || 409).json({ error: priced.message, soldOut: priced.soldOut || [] });
    }
    const trustedItems = priced.items;

    const stock = await checkStock(trustedItems);
    if (!stock.ok) {
      return res.status(409).json({ error: stock.message, soldOut: stock.soldOut || [] });
    }

    const line_items = trustedItems.map(item => ({
      price_data: {
        currency: 'usd',
        product_data: {
          name: item.title,
          images: item.image ? [item.image] : [],
          description: 'Handmade by TheMoonPenguinShop, made by hand in Westport, CT',
        },
        unit_amount: item.unitAmount,
        ...(SALES_TAX_ENABLED ? { tax_behavior: 'exclusive' } : {}),
      },
      quantity: item.quantity,
    }));

    // Item total before any promo code, in cents. Uses the Etsy price, not
    // whatever the browser sent, so the free-shipping threshold cannot be gamed.
    const subtotal = line_items.reduce((sum, li) => sum + li.price_data.unit_amount * li.quantity, 0);
    const usShippingIsFree = subtotal >= US_FREE_SHIPPING_MINIMUM;

    const attribution = (req.body && req.body.attribution) || {};
    const tags = {
      source: cleanTag(attribution.source, 'direct'),
      campaign: cleanTag(attribution.campaign, 'none'),
    };

    const sessionConfig = {
      payment_method_types: ['card'],
      line_items,
      mode: 'payment',
      success_url: `${SUCCESS_URL}?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: CANCEL_URL,
      // Lets customers type a promo code (e.g. from a QR insert card) at
      // checkout. The codes themselves are created in the Stripe Dashboard
      // under Product catalog > Coupons > Promotion codes -- no code change
      // needed to add, change, or retire a code.
      allow_promotion_codes: true,
      shipping_address_collection: {
        allowed_countries: ['US', 'CA', 'GB', 'AU', 'NZ', 'IE', 'FR', 'DE', 'IT', 'ES', 'NL', 'BE', 'CH', 'AT', 'SE', 'NO', 'DK', 'FI', 'JP', 'KR', 'SG', 'HK', 'MX', 'BR', 'AR', 'CL', 'CO', 'IN', 'ZA', 'IL', 'AE', 'PT', 'GR', 'PL', 'CZ', 'HU', 'RO'],
      },
      shipping_options: [
        {
          shipping_rate_data: {
            type: 'fixed_amount',
            fixed_amount: { amount: usShippingIsFree ? 0 : US_SHIPPING_COST, currency: 'usd' },
            display_name: usShippingIsFree ? 'US Addresses Only: Free Shipping' : 'US Addresses Only: Standard Shipping',
            delivery_estimate: {
              minimum: { unit: 'business_day', value: 3 },
              maximum: { unit: 'business_day', value: 7 },
            },
          },
        },
        {
          shipping_rate_data: {
            type: 'fixed_amount',
            fixed_amount: { amount: INTERNATIONAL_SHIPPING_COST, currency: 'usd' },
            display_name: 'International (Outside US): $22.00',
            delivery_estimate: {
              minimum: { unit: 'business_day', value: 7 },
              maximum: { unit: 'business_day', value: 21 },
            },
          },
        },
      ],
      phone_number_collection: { enabled: true },
      custom_fields: [{
        key: 'gift_message',
        label: { type: 'custom', custom: 'Gift message (optional)' },
        type: 'text',
        optional: true,
      }],
      metadata: {
        product_ids: trustedItems.map(i => i.productId).join(','),
        // id:quantity pairs; the inventory app reads these to take the sale off Etsy's stock.
        cart: trustedItems.map(i => `${i.productId}:${i.quantity}`).join(',').slice(0, 500),
        product_titles: trustedItems.map(i => i.title).join(' | ').slice(0, 500),
        item_count: String(trustedItems.length),
        ...tags,
      },
      // Copied onto the payment too, so it shows on the order in the Stripe Dashboard.
      payment_intent_data: { metadata: tags },
    };

    if (SALES_TAX_ENABLED) {
      sessionConfig.automatic_tax = { enabled: true };
    }

    const session = await getStripe().checkout.sessions.create(sessionConfig);

    res.status(200).json({ sessionId: session.id });
  } catch (err) {
    console.error('Stripe error:', err);
    res.status(500).json({ error: err.message });
  }
};

module.exports.normalizeItems = normalizeItems;
module.exports.checkStock = checkStock;
