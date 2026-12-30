const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { etsyPriceToCents } = require('../lib/etsyPrice');

const CATALOG_URL = 'https://themoonpenguinshop.com/products.json';

const catalog = [
  {
    id: 4621878568,
    listingId: 4621878568,
    title: 'Angel Pill Case',
    price: 35,
    images: ['https://example.com/angel.jpg'],
  },
  {
    id: 1,
    listingId: 4386301626,
    title: 'Brass bunny rabbit pill box',
    price: 36,
    images: ['https://example.com/bunny.jpg'],
  },
];

function listingPayload(overrides = {}) {
  return {
    listing_id: 4621878568,
    title: 'Angel Pill Case: Stainless Steel Storage Case',
    state: 'active',
    quantity: 1,
    price: { amount: 3500, divisor: 100, currency_code: 'USD' },
    shop: { shop_name: 'TheMoonPenguinShop' },
    images: [{ rank: 1, url_fullxfull: 'https://i.etsystatic.com/angel.jpg' }],
    ...overrides,
  };
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    ended: false,
    setHeader(key, value) { this.headers[key] = value; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    end() { this.ended = true; return this; },
  };
}

describe('etsyPriceToCents', () => {
  it('converts Etsy amount/divisor money into Stripe cents', () => {
    assert.equal(etsyPriceToCents({ amount: 3500, divisor: 100, currency_code: 'USD' }), 3500);
    assert.equal(etsyPriceToCents({ amount: 36, divisor: 1, currency_code: 'USD' }), 3600);
    assert.equal(etsyPriceToCents({ amount: 1299, divisor: 100, currency_code: 'USD' }), 1299);
  });

  it('rejects missing, zero, or non-USD prices', () => {
    assert.equal(etsyPriceToCents(null), null);
    assert.equal(etsyPriceToCents({ amount: 0, divisor: 100, currency_code: 'USD' }), null);
    assert.equal(etsyPriceToCents({ amount: 3500, divisor: 100, currency_code: 'EUR' }), null);
  });
});

describe('checkout handler', () => {
  let checkout;
  let createdSessions;
  let fetchImpl;
  let originalFetch;
  let originalEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    process.env.STRIPE_SECRET_KEY = 'sk_test_dummy';
    process.env.ETSY_KEYSTRING = 'test-keystring';
    process.env.ETSY_SHARED_SECRET = 'test-secret';
    delete process.env.INVENTORY_URL;
    delete process.env.INVENTORY_API_KEY;
    delete process.env.ENABLE_SALES_TAX;

    createdSessions = [];
    const stripePath = require.resolve('stripe');
    require.cache[stripePath] = {
      id: stripePath,
      filename: stripePath,
      loaded: true,
      exports: function Stripe() {
        return {
          checkout: {
            sessions: {
              create: async (config) => {
                createdSessions.push(config);
                return { id: 'cs_test_123' };
              },
            },
          },
        };
      },
    };

    originalFetch = global.fetch;
    fetchImpl = async (url) => {
      throw new Error(`unexpected fetch: ${url}`);
    };
    global.fetch = (...args) => fetchImpl(...args);

    const checkoutPath = require.resolve('../api/checkout');
    const pricePath = require.resolve('../lib/etsyPrice');
    delete require.cache[checkoutPath];
    delete require.cache[pricePath];
    checkout = require('../api/checkout');
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env = originalEnv;
    delete require.cache[require.resolve('../api/checkout')];
    delete require.cache[require.resolve('../lib/etsyPrice')];
    delete require.cache[require.resolve('stripe')];
  });

  function stubCatalogAndListing({ listing = listingPayload(), catalogStatus = 200, listingStatus = 200, listingBody } = {}) {
    fetchImpl = async (url) => {
      const href = String(url);
      if (href === CATALOG_URL) {
        if (catalogStatus !== 200) return jsonResponse(catalogStatus, { error: 'catalog down' });
        return jsonResponse(200, catalog);
      }
      if (href.startsWith('https://api.etsy.com/v3/application/listings/')) {
        if (listingStatus === 404) return jsonResponse(404, { error: 'not found' });
        if (listingStatus !== 200) return jsonResponse(listingStatus, { error: 'etsy down' });
        return jsonResponse(200, listingBody || listing);
      }
      if (href.includes('/api/stock-check')) {
        return jsonResponse(200, { ok: true, items: [] });
      }
      throw new Error(`unexpected fetch: ${href}`);
    };
  }

  async function post(body) {
    const res = mockRes();
    await checkout({ method: 'POST', body }, res);
    return res;
  }

  it('ignores a tampered low browser price and charges the Etsy listing price', async () => {
    stubCatalogAndListing();
    const res = await post({
      items: [{
        title: 'Hacked title',
        price: 0.5,
        image: 'https://evil.example/x.jpg',
        productId: 4621878568,
        quantity: 1,
      }],
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.sessionId, 'cs_test_123');
    assert.equal(createdSessions.length, 1);
    const line = createdSessions[0].line_items[0];
    assert.equal(line.price_data.unit_amount, 3500);
    assert.equal(line.price_data.product_data.name, 'Angel Pill Case: Stainless Steel Storage Case');
    assert.deepEqual(line.price_data.product_data.images, ['https://i.etsystatic.com/angel.jpg']);
    assert.equal(createdSessions[0].shipping_options[0].shipping_rate_data.fixed_amount.amount, 0);
  });

  it('maps an older website product id to its Etsy listing id before charging', async () => {
    const seen = [];
    stubCatalogAndListing({
      listing: listingPayload({
        listing_id: 4386301626,
        title: 'Brass bunny rabbit pill box',
        price: { amount: 3600, divisor: 100, currency_code: 'USD' },
        images: [{ rank: 1, url_fullxfull: 'https://i.etsystatic.com/bunny.jpg' }],
      }),
    });
    const inner = fetchImpl;
    fetchImpl = async (url, opts) => {
      seen.push(String(url));
      return inner(url, opts);
    };

    const res = await post({
      items: [{ title: 'Bunny', price: 1, productId: 1, quantity: 1 }],
    });

    assert.equal(res.statusCode, 200);
    assert.ok(seen.some(url => url.includes('/listings/4386301626')));
    assert.equal(createdSessions[0].line_items[0].price_data.unit_amount, 3600);
    assert.equal(createdSessions[0].metadata.product_ids, '1');
  });

  it('refuses an unknown product id', async () => {
    stubCatalogAndListing();
    const res = await post({
      items: [{ title: 'Nope', price: 12, productId: 9999999999, quantity: 1 }],
    });

    assert.equal(res.statusCode, 409);
    assert.match(res.body.error, /no longer available/i);
    assert.equal(createdSessions.length, 0);
  });

  it('refuses a missing or invalid product id', async () => {
    stubCatalogAndListing();
    const missing = await post({ items: [{ title: 'No id', price: 12, quantity: 1 }] });
    assert.equal(missing.statusCode, 409);
    assert.equal(createdSessions.length, 0);

    const invalid = await post({ title: 'Test', price: 0.5, productId: 'test' });
    assert.equal(invalid.statusCode, 409);
    assert.equal(createdSessions.length, 0);
  });

  it('refuses the sale when the Etsy price lookup fails', async () => {
    stubCatalogAndListing({ listingStatus: 503 });
    const res = await post({
      items: [{ title: 'Angel', price: 35, productId: 4621878568, quantity: 1 }],
    });

    assert.equal(res.statusCode, 409);
    assert.match(res.body.error, /couldn't confirm the price/i);
    assert.equal(createdSessions.length, 0);
  });

  it('refuses the sale when Etsy credentials are missing', async () => {
    delete process.env.ETSY_KEYSTRING;
    delete process.env.ETSY_SHARED_SECRET;
    stubCatalogAndListing();
    const res = await post({
      items: [{ title: 'Angel', price: 1, productId: 4621878568, quantity: 1 }],
    });

    assert.equal(res.statusCode, 409);
    assert.match(res.body.error, /couldn't confirm the price/i);
    assert.equal(createdSessions.length, 0);
  });

  it('refuses quantities above Etsy stock', async () => {
    stubCatalogAndListing({ listing: listingPayload({ quantity: 1 }) });
    const res = await post({
      items: [{ title: 'Angel', price: 35, productId: 4621878568, quantity: 2 }],
    });

    assert.equal(res.statusCode, 409);
    assert.match(res.body.error, /sold out/i);
    assert.equal(createdSessions.length, 0);
  });

  it('keeps the legacy single-item body working with a server-side price', async () => {
    stubCatalogAndListing();
    const res = await post({
      title: 'Browser title',
      price: 0.5,
      image: 'https://evil.example/x.jpg',
      productId: '4621878568',
    });

    assert.equal(res.statusCode, 200);
    assert.equal(createdSessions[0].line_items[0].price_data.unit_amount, 3500);
    assert.equal(createdSessions[0].line_items[0].quantity, 1);
  });

  it('uses the server-side subtotal for the free US shipping threshold', async () => {
    stubCatalogAndListing({
      listing: listingPayload({
        price: { amount: 1200, divisor: 100, currency_code: 'USD' },
      }),
    });
    const res = await post({
      items: [{ title: 'Angel', price: 100, productId: 4621878568, quantity: 1 }],
    });

    assert.equal(res.statusCode, 200);
    assert.equal(createdSessions[0].line_items[0].price_data.unit_amount, 1200);
    assert.equal(createdSessions[0].shipping_options[0].shipping_rate_data.fixed_amount.amount, 600);
  });
});
