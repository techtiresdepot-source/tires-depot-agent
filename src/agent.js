'use strict';

const Anthropic = require('@anthropic-ai/sdk');
const fs        = require('fs');
const { google } = require('googleapis');
const { findDeltaParts, routeCatalog, deltaReply } = require('./delta-inventory');

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const BOT_VERSION = '2026-12-11-balance-eligible-mounted-tires';
console.log(`[BOT VERSION] ${BOT_VERSION}`);

// ── Business rules ──────────────────────────────────────────────────────────
const BIZ = {
  taxRate: 0.07,
  mountStandard: 25,
  mountLarge: 35,
  largeMountSizes: ['385/65R22.5', '425/65R22.5'],
  valve: 5,           // optional — only if stem is worn/oxidized
  disposal: 10,        // optional — tire disposal when mounting with us
  disposalBalloon: 25,
  creditSurcharge: 0.03, // 3% surcharge for credit card payments
  cashDiscount: false,   // no cash discount
  mountDiscount: 5,
  balancing: 35,       // optional for steer and all-position tires mounted with us
  freeDeliveryZone: 'área de Miami',
  weeklyDeliveryZone: 'West Palm Beach los jueves',
  phone: '+1 (786) 518-5105',  // public WhatsApp for social inquiries
  contactChannel: 'WhatsApp chat',
  address: '12301 NW 116th Ave, Suite 106, Medley FL 33178',  // warehouse/office
  deltaMedleyAddress: '9710 NW 115 Way, Bay #1, Medley, FL 33178',
  serviceAddress: '9710 NW 114 Way Bay#1, Medley FL 33178',      // service center for mounting
  serviceLat: 25.876764,
  serviceLng: -80.355644,
  email: 'info@tires-depot.com',
  url: 'https://tires-depot.com/shop/',
  hours: 'Lunes a viernes de 9 a. m. a 5 p. m.; sábado de 9 a. m. a 1 p. m. Cerrado domingos y festivos.',
};

const FINANCE_OPTIONS = [
  { name: 'Snap Finance',           note: 'Aprobación en minutos, sin crédito requerido', noteEn: 'Approval in minutes, no credit required' },
  { name: 'Acima',                  note: 'Lease-to-own, sin score mínimo', noteEn: 'Lease-to-own, no minimum score' },
  { name: 'American First Finance', note: 'Financiación flexible, sin depósito', noteEn: 'Flexible financing, no deposit' },
  { name: 'Koalafi',                note: 'Aprobación rápida, sin crédito perfecto', noteEn: 'Fast approval, perfect credit not required' },
];

const POSITION_KEYWORDS = {
  steer:          ['steer','direccion','dirección','direccional','delantera','adelante','front','steering','eje delantero','frontal','delantero','del frente','frente'],
  traction:       ['traction','traccion','tracción','drive','motriz','trasera','rear','eje trasero'],
  trailer:        ['trailer','remolque'],
  'all position': ['all position','all-position','todas posiciones','toda posición','multi','universal'],
};

// Map session position key → exact WooCommerce attribute value
const POSITION_WC_VALUE = {
  steer:          'Steer',
  traction:       'Traction',
  trailer:        'Trailer',
  'all position': 'All Position',
};

function normalizePosition(text) {
  const t = text.toLowerCase();
  for (const [key, kws] of Object.entries(POSITION_KEYWORDS)) {
    if (kws.some(k => t.includes(k))) return key;
  }
  return null;
}

// ── Lead logger ─────────────────────────────────────────────────────────────
const LOG_FILE = process.env.LEADS_LOG || '/tmp/leads.csv';

function ensureLogHeader() {
  if (!fs.existsSync(LOG_FILE)) {
    fs.writeFileSync(LOG_FILE, 'fecha,canal,telefono,nombre,email,consulta\n', 'utf8');
  }
}

function logLead({ platform, phone, name, email, query }) {
  try {
    ensureLogHeader();
    const clean = s => (s||'').replace(/,/g,' ').replace(/"/g,'').trim();
    const row = `"${new Date().toISOString()}","${clean(platform)}","${clean(phone)}","${clean(name)}","${clean(email)}","${clean(query).substring(0,120)}"\n`;
    fs.appendFileSync(LOG_FILE, row, 'utf8');
    console.log(`[LEAD] ${platform} | ${phone} | ${name} | ${email||'no email'} | ${query}`);
  } catch (e) {
    console.error('Lead log error:', e.message);
  }
}

function updateLeadEmail(phone, email) {
  try {
    ensureLogHeader();
    const content  = fs.readFileSync(LOG_FILE, 'utf8');
    const lines    = content.split('\n');
    let updated    = false;
    const newLines = lines.map(line => {
      if (line.includes(`"${phone}"`) && line.includes(',"",')) {
        updated = true;
        return line.replace('","",' , `","${email}",`);
      }
      return line;
    });
    if (updated) fs.writeFileSync(LOG_FILE, newLines.join('\n'), 'utf8');
  } catch (e) {
    console.error('Lead email update error:', e.message);
  }
}

// ── Google Sheets conversation logger ───────────────────────────────────────
const SHEETS_ORDER_LOGGING_ENABLED = process.env.GOOGLE_SHEETS_ORDERS_ENABLED === 'true';
const SHEET_ID  = process.env.GOOGLE_SHEET_ID;
const SHEET_LEADS_TAB  = 'Pedidos';

let sheetsClient = null;

async function getSheetsClient() {
  if (sheetsClient) return sheetsClient;
  const auth = new google.auth.GoogleAuth({
    credentials: {
      client_email: process.env.GOOGLE_CLIENT_EMAIL,
      private_key:  (process.env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
    },
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  sheetsClient = google.sheets({ version: 'v4', auth });
  return sheetsClient;
}

// Google Sheets — only confirmed orders are logged (Pedidos tab)

async function ensureLeadsSheetHeaders() {
  try {
    const sheets = await getSheetsClient();
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: SHEET_ID,
      range: `${SHEET_LEADS_TAB}!A1:J1`,
    });
    if (!res.data.values || res.data.values.length === 0) {
      await sheets.spreadsheets.values.update({
        spreadsheetId: SHEET_ID,
        range: `${SHEET_LEADS_TAB}!A1`,
        valueInputOption: 'RAW',
        requestBody: { values: [['fecha','nombre','empresa','direccion','telefono','email','pedido','total','modalidad','promo']] },
      });
    }
  } catch (e) {
    console.error('Leads sheet header error:', e.message);
  }
}
if (SHEETS_ORDER_LOGGING_ENABLED) ensureLeadsSheetHeaders().catch(() => {});

async function logOrderToSheet({ name, company, address, phone, email, order, total, modalidad, promo }) {
  if (!SHEETS_ORDER_LOGGING_ENABLED) return false;
  try {
    const sheets = await getSheetsClient();
    const row = [
      new Date().toISOString(),
      name      || '',
      company   || '',
      address   || '',
      phone     || '',
      email     || '',
      (order    || '').substring(0, 300),
      total     || '',
      modalidad || '',
      promo     || 'no',
    ];
    await sheets.spreadsheets.values.append({
      spreadsheetId: SHEET_ID,
      range: `${SHEET_LEADS_TAB}!A:J`,
      valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: [row] },
    });
    console.log(`[SHEET ORDER] ${name} | ${email} | ${total}`);
    return true;
  } catch (e) {
    console.error('Order sheet log error:', e.message);
    return false;
  }
}


// ── WooCommerce inventory ───────────────────────────────────────────────────
const WC_BASE = process.env.WC_STORE_URL || 'https://tires-depot.com';
const WC_KEY  = process.env.WC_CONSUMER_KEY;
const WC_SEC  = process.env.WC_CONSUMER_SECRET;
const cache   = { data: null, ts: 0, ttl: 2 * 60 * 1000 }; // 2 min cache

async function fetchAllInventory(forceRefresh=false) {
  if (!forceRefresh && cache.data && Date.now() - cache.ts < cache.ttl) return cache.data;
  const auth = Buffer.from(`${WC_KEY}:${WC_SEC}`).toString('base64');
  const all  = [];
  let page   = 1;
  while (true) {
    const res   = await fetch(`${WC_BASE}/wp-json/wc/v3/products?per_page=100&page=${page}&status=publish&_fields=id,name,price,regular_price,sale_price,on_sale,date_on_sale_from,date_on_sale_to,stock_status,stock_quantity,in_stock,manage_stock,purchasable,tags,attributes,categories`, { headers: { Authorization: `Basic ${auth}` }, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`WC API error: ${res.status}`);
    const batch = await res.json();
    if (!batch.length) break;
    all.push(...batch);
    if (batch.length < 100) break;
    page++;
  }

  // Debug: log ALL 11R22.5 products with their raw price fields
  const firestones = all.filter(p => p.name.toUpperCase().includes('FIRESTONE') || p.name.toUpperCase().includes('11R22'));
  firestones.forEach(p => {
    console.log(`[11R22/FIRESTONE RAW] "${p.name}" price="${p.price}" reg="${p.regular_price}" sale="${p.sale_price}" status=${p.stock_status} qty=${p.stock_quantity}`);
  });
  if (firestones.length === 0) console.log('[11R22/FIRESTONE RAW] NONE RETURNED FROM API');
  // Debug: log ALL attributes of first few products to verify structure
  if (all.length > 0) {
    all.slice(0, 3).forEach(p => {
      console.log('[WC ATTRS]', p.name);
      console.log('  attributes:', JSON.stringify(p.attributes?.map(a => ({
        name: a.name,
        slug: a.slug,
        options: a.options
      }))));
      console.log('  tags:', JSON.stringify(p.tags?.map(t => ({ name: t.name, slug: t.slug }))));
    });
  }

  const mapped = all.map(p => ({
    id:       p.id,
    name:     p.name,
    price:    parseFloat(p.price) || parseFloat(p.regular_price) || parseFloat(p.sale_price) || 0,
    regularPrice: parseFloat(p.regular_price) || 0,
    salePrice:    parseFloat(p.sale_price) || 0,
    onSale:       p.on_sale === true,
    saleFrom:     p.date_on_sale_from || null,
    saleTo:       p.date_on_sale_to || null,
    stock:    (p.stock_quantity ?? 0) || stockFromMeta(p),
    inStock:  p.stock_status === 'instock' || p.in_stock === true || (p.stock_quantity != null && p.stock_quantity > 0) || stockFromMeta(p) > 0,
    tags:     p.tags || [],
    size:     attr(p,'tamano') || attr(p,'tamaño') || attr(p,'size') || sizeFromName(p.name),
    brand:    attr(p,'marca') || attr(p,'brand') || attr(p,'pa_brand') || brandFromTags(p) || brandFromName(p.name),
    position: attr(p,'position') || attr(p,'posicion') || attr(p,'posición') || posFromName(p.name),
    type:     p.categories?.some(c => c.slug.includes('camion') || c.slug.includes('truck')) ? 'truck' : 'passenger',
  }));
  // Debug: log products being filtered out
  mapped.filter(p => !p.inStock || p.price <= 0).slice(0,10).forEach(p =>
    console.log(`[FILTERED OUT] "${p.name}" inStock=${p.inStock} price=${p.price} qty=${p.stock} status=${p.stock_status}`)
  );
  cache.data = mapped.filter(p => p.inStock && p.price > 0);
  console.log(`[CACHE] ${cache.data.length} products in cache (from ${all.length} total)`);
  cache.ts = Date.now();

  // Debug: log brand resolution for first 5 products
  cache.data.slice(0, 5).forEach(p => {
    console.log(`[BRAND RESOLVED] "${p.name}" → brand="${p.brand}" size="${p.size}" pos="${p.position}"`);
  });

  return cache.data;
}

// ── Stock from bodega meta fields ───────────────────────────────────────────
// Stock is stored in custom meta fields _stock_bodega1, _stock_bodega2, _stock_bodega3
function stockFromMeta(p) {
  const meta = p.meta_data || [];
  let total = 0;
  for (const m of meta) {
    if (m.key && m.key.startsWith('_stock_')) {
      const qty = parseInt(m.value) || 0;
      total += qty;
    }
  }
  return total;
}

// ── attr(): find a WooCommerce product attribute by name/slug ───────────────
// Handles: pa_ prefix, accents, case differences, partial matches both ways
function attr(p, name) {
  const normalize = s => s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/^pa_/, '')
    .trim();

  const target = normalize(name);

  const a = p.attributes?.find(x => {
    const attrName = normalize(x.name || '');
    const attrSlug = normalize(x.slug || '');
    return (
      attrName === target ||
      attrSlug === target ||
      attrName.includes(target) ||
      attrSlug.includes(target) ||
      target.includes(attrName) ||
      target.includes(attrSlug)
    );
  });

  // WooCommerce returns options array for custom attributes
  return a?.options?.[0] || null;
}

// Known brands list — used by brandFromTags and brandFromName
const KNOWN_BRANDS = [
  'Firestone','Yokohama','Headway','Kinbli','Invovic','Itaro','Dplus',
  'Dynastone','Kelly','Pirelli','Continental','Falken','DRC','Drc','Hubtrac','Lanvigator',
  'Ovation','Onix','Westlake','Aplus','Sunfull','Jetway','Kobe','JK',
  'Royal Black','Speedmax','Driveforce','Tornado','Easymax',
];

function brandFromTags(p) {
  const tag = p.tags?.find(t =>
    KNOWN_BRANDS.some(b => t.name.toLowerCase().includes(b.toLowerCase()))
  );
  return tag
    ? KNOWN_BRANDS.find(b => tag.name.toLowerCase().includes(b.toLowerCase()))
    : null;
}

function sizeFromName(n) {
  const m = n.match(/(\d{2,3}[-\/]\d{2,3}[-\/R]\d{2}[\w.]*|\d{2}R\d{2}\.?\d*)/i);
  return m
    ? m[0]
        .replace(/(\d{2,3})-(\d{2,3})-(\d{2})/i, '$1/$2R$3')
        .replace(/(\d{2,3}\/\d{2,3})\/(\d{2})/i, '$1R$2')
        .toUpperCase()
    : null;
}

function brandFromName(n) {
  return KNOWN_BRANDS.find(b => n.toLowerCase().includes(b.toLowerCase())) || '';
}

function posFromName(n) {
  const l = n.toLowerCase();
  if (l.includes('steer'))                            return 'Steer';
  if (l.includes('traction') || l.includes('drive'))  return 'Traction';
  if (l.includes('trailer'))                          return 'Trailer';
  if (l.includes('all position'))                     return 'All Position';
  return '';
}

function normalizeSize(s) {
  let v = (s||'').toUpperCase()
    .replace(/(\d{2,3})[\/\-](\d{2,3})[\/](\d{2})/g, '$1/$2R$3');
  return v.replace(/[^A-Z0-9]/g,'');
}

function normalizeRim(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 3) return `${digits.slice(0, 2)}.${digits[2]}`;
  if (digits.length === 2) return digits;
  return null;
}

function buildMetricSize(width, profile, rimRaw) {
  const rim = normalizeRim(rimRaw);
  if (!rim) return null;
  return `${width}/${profile}R${rim}`.toUpperCase();
}

function buildCommercialSize(width, rimRaw) {
  const rim = normalizeRim(rimRaw);
  if (!rim) return null;
  return `${width}R${rim}`.toUpperCase();
}

function extractTireSize(text) {
  return findTireSize(text)?.size || null;
}

function findTireSize(text) {
  const t = String(text || '');

  const commercialWithR = t.match(/\b(1[0-3])\s*R\s*[.]?\s*(2[0-9](?:\s*[.]?\s*[05])?)\b/i);
  if (commercialWithR) {
    const built = buildCommercialSize(commercialWithR[1], commercialWithR[2]);
    if (built) return { size: built, match: commercialWithR };
  }

  const commercialWithSeparator = t.match(/\b(1[0-3])\s*[-\/.]\s*(2[0-9](?:\s*[.]?\s*[05])?)\b/i);
  if (commercialWithSeparator) {
    const built = buildCommercialSize(commercialWithSeparator[1], commercialWithSeparator[2]);
    if (built) return { size: built, match: commercialWithSeparator };
  }

  const compactCommercial = t.match(/\b(1[0-3])\s*[-\/]?\s*(?:R\s*)?(2[0-9])\s*[.]?\s*([05])\b/i);
  if (compactCommercial) {
    return { size: `${compactCommercial[1]}R${compactCommercial[2]}.${compactCommercial[3]}`, match: compactCommercial };
  }

  const separatedMetric = t.match(/\b(\d{3})\s*[\/\-.\s]\s*(\d{2})\s*(?:[\/\-.\s]*R\s*[.]?\s*|[\/\-.\s]+)(\d{2}(?:\s*[.]?\s*[05])?)\b/i);
  if (separatedMetric) {
    const built = buildMetricSize(separatedMetric[1], separatedMetric[2], separatedMetric[3]);
    if (built) return { size: built, match: separatedMetric };
  }

  const compactMetricWithR = t.match(/\b(\d{3})(\d{2})\s*R\s*[.]?\s*(\d{2,3})\b/i);
  if (compactMetricWithR) {
    const built = buildMetricSize(compactMetricWithR[1], compactMetricWithR[2], compactMetricWithR[3]);
    if (built) return { size: built, match: compactMetricWithR };
  }

  const compactMetricPrefix = t.match(/\b(\d{3})(\d{2})\s+(?:(?:R\s*[.]?\s*)?)(\d{2,3})\b/i);
  if (compactMetricPrefix) {
    const built = buildMetricSize(compactMetricPrefix[1], compactMetricPrefix[2], compactMetricPrefix[3]);
    if (built) return { size: built, match: compactMetricPrefix };
  }

  const compactMetric = t.match(/\b(\d{3})(\d{2})(\d{2,3})\b/);
  if (compactMetric) {
    const built = buildMetricSize(compactMetric[1], compactMetric[2], compactMetric[3]);
    if (built) return { size: built, match: compactMetric };
  }

  const explicit = t.match(/\b(\d{2,3}\s*\/\s*\d{2,3}\s*R\s*\d{2}(?:\.\d)?|\d{2,3}\s*\/\s*\d{2,3}\s*\/\s*R\s*\d{2}(?:\.\d)?|\d{2,3}\s*\/\s*\d{2,3}\s*\/\s*\d{2}(?:\.\d)?|11\s*R\s*\d{2}(?:\.\d)?|\d{2}\s*R\s*\d{2}(?:\.\d)?)\b/i);
  if (!explicit) return null;
  const size = explicit[1]
    .replace(/\s+/g, '')
    .replace(/\s*\/\s*/g, '/')
    .replace(/(\d{2,3}\/\d{2,3})\/R/i, '$1R')
    .replace(/(\d{2,3}\/\d{2,3})\/(\d{2}(?:\.\d)?)/i, '$1R$2')
    .toUpperCase();
  return { size, match: explicit };
}

function isRimOnlySize(text) {
  const t = String(text || '').trim();
  if (extractTireSize(t)) return false;
  return /\b(?:rin|rim|r)?\s*(?:22\s*[.]?\s*5|24\s*[.]?\s*5|22|24)\b/i.test(t)
    && !/\b\d{3}\s*[\/\-\s]?\s*\d{2}\b/i.test(t)
    && !/\b1[0-3]\s*R?\s*2[0-9]/i.test(t);
}

function askPreciseSizeForRimReply(text='', session=null) {
  if (isEnglishMessage(text, session)) {
    return 'Is it regular 11R22.5 or low profile, like 295/75R22.5 or 275/80R22.5?';
  }
  return '¿Es regular 11R22.5 o low profile, como 295/75R22.5 o 275/80R22.5?';
}

function noStockReply(size, text='', session=null) {
  if (isEnglishMessage(text, session)) return `Sorry, we don't have tires in size ${size} in stock right now.`;
  return `Lo siento, no tenemos llantas de la medida ${size} en stock en este momento.`;
}

function filterTires(size, position, brand, origin) {
  let tires = cache.data || [];

  if (size) {
    const q = normalizeSize(size);
    tires = tires.filter(p => {
      const attrSize = normalizeSize(p.size);
      const nm       = normalizeSize(p.name);
      return attrSize === q || nm.includes(q);
    });
  }

  if (position) {
    const wcVal = (POSITION_WC_VALUE[position] || position).toLowerCase();
    tires = tires.filter(p => {
      const pp = (p.position||'').toLowerCase();
      return pp === wcVal;
    });
  }

  if (brand) {
    const normalize = s => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');
    const b = normalize(brand);
    const beforeBrand = tires.length;
    tires = tires.filter(p => {
      const pb = normalize(p.brand || '');
      const pn = normalize(p.name  || '');
      return pb.includes(b) || pn.includes(b);
    });
    console.log(`[BRAND FILTER] brand=${brand} before=${beforeBrand} after=${tires.length} sample=${tires.slice(0,2).map(t=>t.brand+' '+t.size).join(', ')}`);
    if (tires.length === 0) {
      // Log what brands were available before brand filter
      const normalize2 = s => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');
      const allBrandsInSize = [...new Set((cache.data||[]).filter(p => {
        if (!size) return true;
        const q = normalizeSize(size);
        return normalizeSize(p.size) === q || normalizeSize(p.name).includes(q);
      }).map(p => p.brand))];
      console.log(`[BRAND FILTER MISS] available brands for ${size}: ${allBrandsInSize.join(', ')}`);
    }
  }

  if (origin) {
    const o = origin.toUpperCase();
    tires = tires.filter(p => (p.name||'').toUpperCase().includes(o));
  }

  return tires.sort((a,b) => a.price - b.price);
}

function formatInventoryOption(tire, index, isTruck) {
  const label = tire.name || `${tire.brand || 'Llanta'} ${tire.size || ''}`.trim();
  return `${index+1}. *${label}* — $${tire.price}/llanta | ${tire.stock} en stock${isTruck ? ` | Pos: ${tire.position||'N/A'}` : ''}`;
}

function inventorySelectionQuestion(text='', session=null) {
  return isEnglishMessage(text, session) ? 'Which one do you prefer?' : '¿Cuál prefieres?';
}

function inventoryQuantityQuestion(text='', session=null) {
  return isEnglishMessage(text, session) ? 'How many tires do you need?' : '¿Cuántas llantas necesitas?';
}

function inventoryFollowupQuestion(optionCount, text='', session=null) {
  if (optionCount === 1) {
    if (session?.awaitingQuantity) return inventoryQuantityQuestion(text, session);
    return isEnglishMessage(text, session) ? 'Would you like option 1?' : '¿Quieres la opción 1?';
  }
  return inventorySelectionQuestion(text, session);
}

function buildExactInventoryReplyFromSearches(session, text='') {
  const searches = (session.searches || []).filter(s => s && Array.isArray(s.tires) && s.tires.length > 0);
  if (searches.length === 0) return '';
  const blocks = searches.map(s => {
    const isTruck = getRimSize(s.size) >= 22.5;
    return s.tires.map((t, i) => formatInventoryOption(t, i, isTruck)).join('\n');
  });
  const optionCount = searches.reduce((sum, s) => sum + (s.tires || []).length, 0);
  return `${blocks.join('\n\n')}\n\n${inventoryFollowupQuestion(optionCount, text, session)}`;
}

function asksToRepeatInventoryOptions(text='') {
  return /opciones|lista|repite|cu[aá]les eran|cu[aá]l prefieres|available|options|which one|show.*again|send.*again/i.test(text);
}

function getRimSize(size) {
  const m = (size||'').match(/(?:[Rr\/\-])(\d+\.?\d*)$/);
  return m ? parseFloat(m[1]) : 0;
}

function offersMounting(size) {
  return getRimSize(size) >= 22.5;
}

function getMountCost(size) {
  if (!offersMounting(size)) return 0;
  return BIZ.largeMountSizes.some(large => normalizeSize(large) === normalizeSize(size))
    ? BIZ.mountLarge : BIZ.mountStandard;
}

function getDisposalCost(size) {
  if (!offersMounting(size)) return 0;
  return /^(?:425|445)\//.test(size) ? BIZ.disposalBalloon : BIZ.disposal;
}

function calcTotal(tire, qty, withMount, withValve=false, withDisposal=false) {
  if (!offersMounting(tire.size)) withMount = false;
  const tireT     = tire.price * qty;
  const mc        = withMount                  ? getMountCost(tire.size) * qty : 0;
  const vc        = withValve                  ? BIZ.valve * qty : 0;
  const disposal  = withDisposal && withMount  ? getDisposalCost(tire.size) * qty : 0;
  const disc      = withMount                  ? BIZ.mountDiscount * qty : 0;
  const tireTAfterDisc = tireT - disc;
  const taxBase        = tireTAfterDisc + vc;
  const tax            = taxBase * BIZ.taxRate;
  const grand          = tireTAfterDisc + vc + tax + mc + disposal;
  return { tireT, mc, vc, disposal, disc, tireTAfterDisc, tax, grand };
}

// ── Helpers to extract name, phone, email from free text ────────────────────
function extractName(text) {
  const t = text.trim();
  if (/\d|http|@/.test(t)) return null;
  const words = t.split(/\s+/);
  if (words.length >= 1 && words.length <= 4 && t.length <= 40) return t;
  return null;
}

function extractPhone(text) {
  const m = text.replace(/[\s\-().+]/g,'').match(/\d{10,15}/);
  return m ? m[0] : null;
}

function extractEmail(text) {
  const m = text.match(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/);
  return m ? m[0].toLowerCase() : null;
}

// ── Sessions ─────────────────────────────────────────────────────────────────
const sessions = new Map();
const DEFAULT_POSITION_KEY = 'default';

function validRequestedQty(qty) {
  const n = Number.parseInt(qty, 10);
  return Number.isInteger(n) && n >= 1 && n <= 24 ? n : null;
}

function ensureQuantityState(session) {
  if (!session.requestedQtyByPosition) session.requestedQtyByPosition = {};

  // One-time migration from previous duplicated state. After this point the
  // only writable quantity source is session.requestedQtyByPosition.
  const legacyQty = session.pendingQty || session.current?.pendingQty || {};
  Object.entries(legacyQty).forEach(([posKey, qty]) => {
    const validQty = validRequestedQty(qty);
    if (validQty && !session.requestedQtyByPosition[posKey]) {
      session.requestedQtyByPosition[posKey] = validQty;
    }
  });

  (session.searches || []).forEach(search => {
    const posKey = search.position || DEFAULT_POSITION_KEY;
    const validQty = validRequestedQty(search.positionQty || search.qty);
    if (validQty && !session.requestedQtyByPosition[posKey]) {
      session.requestedQtyByPosition[posKey] = validQty;
    }
    delete search.pendingQty;
    delete search.positionQty;
    delete search.qty;
  });

  if (session.current) {
    delete session.current.pendingQty;
    delete session.current.qty;
  }
  delete session.pendingQty;
}

function setRequestedQty(session, posKey, qty, searchKey=null) {
  const validQty = validRequestedQty(qty);
  if (!validQty) return false;
  ensureQuantityState(session);
  session.requestedQtyByPosition[posKey || DEFAULT_POSITION_KEY] = validQty;
  if (searchKey) {
    session.requestedQtyBySearch = session.requestedQtyBySearch || {};
    session.requestedQtyBySearch[searchKey] = validQty;
  }
  return true;
}

const QUANTITY_WORDS = [
  'un|uno|una|one', 'dos|two', 'tres|three', 'cuatro|four', 'cinco|five',
  'seis|six', 'siete|seven', 'ocho|eight', 'nueve|nine', 'diez|ten',
  'once|eleven', 'doce|twelve', 'trece|thirteen', 'catorce|fourteen',
  'quince|fifteen', 'dieciséis|dieciseis|sixteen', 'diecisiete|seventeen',
  'dieciocho|eighteen', 'diecinueve|nineteen', 'veinte|twenty',
  'veintiún|veintiuno|veintiuna|twenty[ -]one', 'veintidós|veintidos|twenty[ -]two',
  'veintitrés|veintitres|twenty[ -]three', 'veinticuatro|twenty[ -]four',
];
const QUANTITY_PATTERN = `(?<![\\w./-])(${[...QUANTITY_WORDS].reverse().join('|')}|[1-9][0-9]?)\\b(?![./-]\\d)`;
const TIRE_UNITS = 'llantas?|tires?|ruedas?|unidades?|pcs?|gomas?';
const POSITION_PATTERN = Object.values(POSITION_KEYWORDS).flat()
  .sort((a, b) => b.length - a.length)
  .map(keyword => `${keyword}(?:es|s)?`)
  .join('|');
const POSITION_QUANTITY = new RegExp(
  `${QUANTITY_PATTERN}[\\s,]*(?:(?:${TIRE_UNITS})\\b[\\s,]*)?(?:(?:de|para|for)\\s+)?(${POSITION_PATTERN})\\b`,
  'gi'
);
const GENERAL_QUANTITY = new RegExp(`${QUANTITY_PATTERN}[\\s,]*(?:${TIRE_UNITS})\\b`, 'i');

function parseRequestedQuantity(value) {
  if (/^\d+$/.test(value)) return validRequestedQty(value);
  const index = QUANTITY_WORDS.findIndex(words => new RegExp(`^(?:${words})$`, 'i').test(value));
  return index < 0 ? null : index + 1;
}

function extractPositionQuantities(text) {
  return [...text.matchAll(POSITION_QUANTITY)]
    .map(([, value, position]) => ({ qty: parseRequestedQuantity(value), posKey: normalizePosition(position) }))
    .filter(({ qty, posKey }) => qty && posKey);
}

function extractGeneralQuantity(text) {
  const match = text.match(GENERAL_QUANTITY);
  return match ? parseRequestedQuantity(match[1]) : null;
}

function extractBareQuantity(text) {
  return parseRequestedQuantity(text.trim());
}

function normalizeProductText(value='') {
  return String(value)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\bjet\s+way\b/g, 'jetway')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function requestedTireBrand(text) {
  const input = ` ${normalizeProductText(text)} `;
  return KNOWN_BRANDS.find(brand => input.includes(` ${normalizeProductText(brand)} `));
}

function tireHasBrand(tire, brand) {
  const wanted = normalizeProductText(brand);
  const inventoryBrand = normalizeProductText(tire.brand);
  return inventoryBrand ? inventoryBrand === wanted
    : ` ${normalizeProductText(tire.name)} `.includes(` ${wanted} `);
}

function findSelection(text, tires) {
  if (!tires || tires.length === 0) return null;
  const wantedBrand = requestedTireBrand(text);
  const isJustNumber = /^\s*\d+\s*$/.test(text);
  const pickMatch = text.match(/(?:número?|opción|el|la|#)\s*([1-9][0-9]?)(?:\s|$)/i)
    || (isJustNumber ? text.match(/(\d+)/) : null);
  if (pickMatch) {
    const idx = Number.parseInt(pickMatch[1], 10) - 1;
    if (idx >= 0 && idx < tires.length && (!wantedBrand || tireHasBrand(tires[idx], wantedBrand))) {
      return { tire: tires[idx], idx, kind: 'index' };
    }
  }
  const normalizedInput = normalizeProductText(text);
  const genericTokens = new Set(['steer','traction','trailer','position','all','tire','tires','llanta','llantas','quiero','necesito']);
  if (wantedBrand) {
    const matches = tires.map((tire, idx) => ({ tire, idx, kind: 'brand' }))
      .filter(({ tire }) => tireHasBrand(tire, wantedBrand));
    if (matches.length === 1) return matches[0];
    const brandTokens = normalizeProductText(wantedBrand).split(' ');
    return matches.find(({ tire }) => normalizeProductText(tire.name).split(' ').some(token =>
      /[a-z]/.test(token) && /\d/.test(token) && !brandTokens.includes(token)
      && normalizedInput.split(' ').includes(token)
    )) || null;
  }
  const brandIdx = tires.findIndex(t => {
    const brand = normalizeProductText(t.brand);
    const name = normalizeProductText(t.name);
    return (brand && normalizedInput.includes(brand))
      || name.split(' ').some(token =>
        token.length >= 4
        && !genericTokens.has(token)
        && !/^\d+$/.test(token)
        && normalizedInput.split(' ').includes(token)
      );
  });
  return brandIdx >= 0 ? { tire: tires[brandIdx], idx: brandIdx, kind: 'brand' } : null;
}

function getSelectionPositionKey(session) {
  const shownPos = session.current?.shownPositions?.length > 0
    ? session.current.shownPositions
    : (session.lastShownPositions || []);
  return shownPos[shownPos.length - 1] || DEFAULT_POSITION_KEY;
}

function getNextUnselectedSearch(session) {
  const seenPositions = new Set();
  for (const search of session.searches || []) {
    if (!search?.tires?.length || !session.current.searchKeys?.includes(search.key)) continue;
    if (!search.position && (session.searches || []).some(other =>
      other !== search && other.position && other.size === search.size
    )) continue;
    const posKey = search.position || DEFAULT_POSITION_KEY;
    if (seenPositions.has(posKey)) continue;
    seenPositions.add(posKey);
    if (session.declinedPositions?.[posKey]) continue;
    if (!session.selectedTiresBySearch?.[search.key]) return search;
  }
  return null;
}

function extractDeclinedPositions(text) {
  const declinePattern = /m[aá]s barat[oa]s?.*(?:otro lado|otra parte)|consegu[ií].*(?:otro lado|otra parte)|no (?:quiero|necesito|llevo|me llevo|voy a llevar|comprar[eé])|ya no|descart[oa]|skip|don't want|do not want|got .* cheaper elsewhere/i;
  return String(text || '')
    .split(/,|;|\bpero\b|\bas[ií] que\b|\bentonces\b|\bbut\b|\bso\b/i)
    .filter(clause => declinePattern.test(clause))
    .flatMap(clause => Object.entries(POSITION_KEYWORDS)
      .filter(([, keywords]) => keywords.some(keyword => clause.toLowerCase().includes(keyword)))
      .map(([position]) => position));
}

function pendingPositionSelectionReply(search, text='', session=null) {
  const options = search.tires.map((tire, index) => formatInventoryOption(tire, index)).join('\n');
  const labelsEs = {
    steer: 'direccional/steer',
    traction: 'tracción/traction',
    trailer: 'trailer/remolque',
    'all position': 'all position/toda posición',
  };
  const label = isEnglishMessage(text, session)
    ? (POSITION_WC_VALUE[search.position] || search.position || 'this position')
    : (labelsEs[search.position] || search.position || 'esta posición');
  const question = isEnglishMessage(text, session)
    ? `Which one do you prefer for ${label}?`
    : `¿Cuál prefieres para ${label}?`;
  return `${options}\n\n${question}`;
}

function wantsFinancing(text) {
  return /financiaci[oó]n|financiamiento|financiar|finance|financing|application|aplicaci[oó]n|aplicar|credito|cr[eé]dito|cuota inicial|inicial|dep[oó]sito|deposit|down payment|how much down/i.test(text);
}

function wantsFinancingHandoff(text, session) {
  if (session.awaitingFinanceNeedAnswer && /\b(si|sí|yes|claro|dale|ok|necesito|quiero|aplicar|aplicaci[oó]n|application)\b/i.test(text)) {
    return true;
  }
  return /(?:necesito|quiero|me interesa|voy a|para)\s+(?:financiaci[oó]n|financiar|finance|financing)|aplicar|aplicaci[oó]n|application|solicitud|tramitar/i.test(text);
}

function isEnglishMessage(text, session=null) {
  if (session && session.language) return session.language === 'en';
  const spanishSignals = /\b(hola|buen[oa]s?|quiero|quer[ií]a|tienes?|tienen|ofrecen|ofreces|necesito|busco|precio|precios|cu[aá]nto|cuanto|medida|llanta|llantas|goma|gomas|financiaci[oó]n|financiamiento|cr[eé]dito|aplicaci[oó]n|cuota|inicial|dep[oó]sito|asesor|mayor|mayoreo|recoger|env[ií]o|entrega|gracias|si|sí)\b/i;
  if (spanishSignals.test(text)) return false;
  // Position words like "steer", "traction", "trailer", "front", "rear" and "drive"
  // are common technical terms in Spanish chats; they should not flip the language.
  return /^(?:hi|hello|hey)[!.?\s]*$/i.test(text)
    || /\b(how much|how much down|down payment|i need|i'm looking|im looking|looking for|can i|get more info|do you have|price for|quote for|tire price|tires price|need tires?|need financing|send application|thank you)\b/i.test(text);
}

function initialLanguageFromText(text='') {
  return isEnglishMessage(text) ? 'en' : 'es';
}

function financingInfoReply(text='', session=null) {
  if (isEnglishMessage(text, session)) {
    const lines = FINANCE_OPTIONS.map(f => `• *${f.name}*: ${f.noteEn}`).join('\n');
    return `We have these 4 financing options:\n\n${lines}\n\nDo you need financing?`;
  }
  const lines = FINANCE_OPTIONS.map(f => `• *${f.name}*: ${f.note}`).join('\n');
  return `Tenemos estas 4 opciones de financiación:\n\n${lines}\n\n¿Necesitas financiación?`;
}

function financingAdvisorReply(text='', session=null) {
  if (isEnglishMessage(text, session)) return 'An advisor will assist you as soon as possible.';
  return 'Te atenderemos a la mayor brevedad posible.';
}

function wantsWholesale(text) {
  return /mayorista|mayoreo|al por mayor|por mayor|wholesale|distribuidor|distribuci[oó]n|bulk|volumen|flota|fleet/i.test(text);
}

function advisorHandoffReply(text='', session=null) {
  if (isEnglishMessage(text, session)) return 'An advisor will assist you as soon as possible.';
  return 'Te atenderemos a la mayor brevedad posible.';
}

function completedOrderReply(modalidad, text='', session=null) {
  const english = isEnglishMessage(text, session);
  if (modalidad === 'monte') {
    return english
      ? 'Thank you. Your order has been recorded. You can bring your vehicle to *9710 NW 114 Way Bay#1, Medley FL 33178*, Mon-Fri 9am-5pm or Sat 9am-1pm. No appointment needed.'
      : 'Gracias. Tu pedido quedó registrado. Puedes traer tu vehículo a *9710 NW 114 Way Bay#1, Medley FL 33178*, Lun-Vie 9am-5pm o Sáb 9am-1pm. Sin cita previa.';
  }
  if (modalidad === 'delivery') {
    return english
      ? 'Thank you. Your order has been recorded. We will notify you when it is out for delivery.'
      : 'Gracias. Tu pedido quedó registrado. Te avisaremos cuando salga para entrega.';
  }
  return english
    ? 'Thank you. Your order has been recorded. You can pick it up at *12301 NW 116th Ave, Suite 106, Medley FL 33178*, Mon-Fri 9am-5pm or Sat 9am-1pm.'
    : 'Gracias. Tu pedido quedó registrado. Puedes recogerlo en *12301 NW 116th Ave, Suite 106, Medley FL 33178*, Lun-Vie 9am-5pm o Sáb 9am-1pm.';
}

function cartSummary(session, text='', showSubtotal=true) {
  const english = isEnglishMessage(text, session);
  const lines = (session.cartLines || []).filter(line => line.tire && line.qty);
  if (!lines.length) return english ? 'Your cart is empty.' : 'Tu carrito está vacío.';
  const title = english ? '*YOUR ORDER*' : '*TU PEDIDO*';
  const subtotal = lines.reduce((sum, line) => sum + line.qty * line.tire.price, 0);
  const subtotalUSD = new Intl.NumberFormat('en-US', {
    style: 'currency', currency: 'USD', minimumFractionDigits: 0, maximumFractionDigits: 2,
  }).format(subtotal);
  const summary = [
    title,
    ...lines.map((line, index) => {
      const position = line.position ? ` | ${line.position}` : '';
      const unit = english ? 'tire' : 'llanta';
      return `${index + 1}. ${line.qty}x ${line.tire.name || `${line.tire.brand} ${line.size}`}${position} | $${line.tire.price}/${unit}`;
    }),
  ];
  if (showSubtotal) summary.push(`${english ? 'Subtotal before tax' : 'Subtotal antes de impuestos'}: ${subtotalUSD}`);
  return summary.join('\n');
}

function removeCartLine(session, command={}) {
  const lines = (session.cartLines || []).filter(line => line.tire && line.qty);
  const normalizedTarget = normalizeProductText(command.target || '');
  if (command.targetType === 'position' && normalizedTarget) {
    const keys = new Set(lines
      .filter(line => normalizeProductText(line.position) === normalizedTarget)
      .map(line => line.key));
    if (keys.size) {
      session.cartLines = session.cartLines.filter(line => !keys.has(line.key));
      return true;
    }
  }
  let target = command.targetIndex ? lines[Number(command.targetIndex) - 1] : null;
  if (!target) {
    const lower = normalizedTarget;
    if (lower) {
      target = lines.find(line =>
        (line.tire.brand && lower.includes(normalizeProductText(line.tire.brand)))
        || (line.tire.name && normalizeProductText(line.tire.name).includes(lower))
        || (line.position && lower.includes(normalizeProductText(line.position)))
      );
    }
  }
  if (!target) return false;
  session.cartLines = session.cartLines.filter(line => line.key !== target.key);
  return true;
}

async function classifyCartReply(text, state, session) {
  try {
    const cart = (session.cartLines || [])
      .filter(line => line.tire && line.qty)
      .map((line, index) => ({
        index: index + 1,
        quantity: line.qty,
        product: line.tire.name,
        position: line.position,
      }));
    const response = await client.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 100,
      temperature: 0,
      system: 'Classify the customer response in a shopping-cart flow. Return JSON only with: {"action":"show_cart|add_item|remove_item|confirm_cart|finish_adding|unclear","targetIndex":null,"target":null,"targetType":"line|product|brand|position|null","hasItemDetails":false}. Understand natural language in Spanish or English. Use remove_item only when removal is requested; include line number in targetIndex or product/brand/position in target and identify targetType. Use add_item when they want another product. Use show_cart when they ask to see/review the order. Use confirm_cart only when they confirm the displayed cart is correct. Use finish_adding when they say their order is complete or that they do not want to add anything else.',
      messages: [{
        role: 'user',
        content: `State: ${state}\nLanguage: ${session.language || 'es'}\nCart: ${JSON.stringify(cart)}\nCustomer: ${text}`,
      }],
    });
    const raw = response.content?.[0]?.text || '';
    const jsonMatch = raw.match(/\{[\s\S]*?\}/);
    const parsed = JSON.parse(jsonMatch?.[0] || '{}');
    const allowed = new Set(['show_cart', 'add_item', 'remove_item', 'confirm_cart', 'finish_adding', 'unclear']);
    const result = {
      action: allowed.has(parsed.action) ? parsed.action : 'unclear',
      targetIndex: Number.isInteger(parsed.targetIndex) ? parsed.targetIndex : null,
      target: typeof parsed.target === 'string' ? parsed.target : null,
      targetType: ['line', 'product', 'brand', 'position'].includes(parsed.targetType) ? parsed.targetType : null,
      hasItemDetails: parsed.hasItemDetails === true,
    };
    console.log(`[CART CLASSIFIER] state=${state} result=${JSON.stringify(result)} raw=${JSON.stringify(raw)}`);
    return result;
  } catch (err) {
    console.error('Cart classification error:', err.message);
    return { action: 'unclear', targetIndex: null, target: null, targetType: null, hasItemDetails: false };
  }
}

function cartActionQuestion(text='', session=null) {
  return isEnglishMessage(text, session)
    ? 'Would you like to add anything else to your order?'
    : '¿Quieres agregar algo más al pedido?';
}

function requestedFulfillment(text) {
  const input = normalizeProductText(text);
  if (/\b(?:monto|monte|montar|montaje|instalar|mount|install)\b/.test(input)
      && !/\b(?:sin|no) (?:monte|montaje|mount|installation)\b/.test(input)) return 'monte';
  if (/\b(?:delivery|envio|deliver)\b/.test(input)) return 'delivery';
  if (/recoger|pickup|pick up|paso a buscar|me las llevo|llevarme|solo quiero las gomas/.test(input)) return 'pickup';
  return null;
}

function serviceRates(lines, getPrice, unit) {
  const prices = new Map();
  for (const { size } of lines) {
    const price = getPrice(size);
    if (!price) continue;
    if (!prices.has(price)) prices.set(price, new Set());
    prices.get(price).add(size);
  }
  return Array.from(prices, ([price, sizes]) =>
    `$${price}/${unit}${prices.size > 1 ? ` (${Array.from(sizes).join(', ')})` : ''}`
  ).join(' · ');
}

function fulfillmentQuestion(text, session) {
  const english = isEnglishMessage(text, session);
  const rates = serviceRates(session.cartLines, getMountCost, english ? 'tire' : 'llanta');
  if (!rates) return english
    ? 'Would you prefer free delivery in the Miami area or pickup?'
    : '¿Prefieres delivery gratis en el área de Miami o pasar a recogerlas?';
  return english
    ? `Mounting costs ${rates} and includes a $${BIZ.mountDiscount} discount on each tire mounted. Would you like mounting, free delivery in the Miami area, or pickup?`
    : `El montaje cuesta ${rates} y recibes $${BIZ.mountDiscount} de descuento por cada llanta que montes. ¿Quieres montaje, delivery gratis en el área de Miami o recogida?`;
}

const MOUNT_SERVICE_QUESTIONS = {
  valves: [`¿Quieres válvulas nuevas ($${BIZ.valve} por llanta)?`, `Would you like new valves ($${BIZ.valve} per tire)?`],
  balance: [`¿Quieres balancear las llantas ($${BIZ.balancing} por llanta)?`, `Would you like tire balancing ($${BIZ.balancing} per tire)?`],
  balanceQty: ['¿Cuántas llantas delanteras o All Position quieres balancear?', 'How many steer or all-position tires would you like balanced?'],
};

function eligibleBalanceQuantity(session) {
  if (session.modalidad !== 'monte') return 0;
  return session.cartLines.reduce((total, line) => {
    const position = normalizePosition(line.tire?.position || line.position || '');
    if (!line.tire || !line.qty || !offersMounting(line.size)) return total;
    return position === 'steer' || position === 'all position' ? total + line.qty : total;
  }, 0);
}

function finalCartReviewReply(text, session) {
  session.awaitingCartConfirmation = true;
  const english = isEnglishMessage(text, session);
  const fulfillment = {
    monte: english ? 'Mounting' : 'Montaje',
    delivery: english ? 'Free delivery in the Miami area' : 'Delivery gratis en el área de Miami',
    pickup: english ? 'Pickup' : 'Recogida en tienda',
  };
  const services = [fulfillment[session.modalidad]];
  const options = session.modalidad === 'monte' ? session.mountServices : null;
  const balanceQty = Math.min(options?.balanceQty || 0, eligibleBalanceQuantity(session));
  if (options?.valves) services.push(english ? 'New valves' : 'Válvulas nuevas');
  if (options?.disposal) services.push(english ? 'Old tire disposal' : 'Manejo de llantas viejas');
  if (balanceQty) services.push(english ? `Balancing: ${balanceQty}` : `Balanceo: ${balanceQty} llanta(s)`);
  return `${cartSummary(session, text, false)}\n${services.join(' · ')}\n\n${cartReviewQuestion(text, session)}`;
}

function confirmedCartQuote(text, session) {
  const english = isEnglishMessage(text, session);
  const lines = session.cartLines.filter(line => line.tire && line.qty);
  const mount = session.modalidad === 'monte';
  const { valves, disposal } = mount ? session.mountServices || {} : {};
  const balanceQty = Math.min(session.mountServices?.balanceQty || 0, eligibleBalanceQuantity(session));
  const totals = { vc: 0, disc: 0, tax: 0, mc: 0, disposal: 0, grand: 0 };
  const quote = [english ? '*QUOTE*' : '*COTIZACIÓN*'];
  const money = value => `$${value.toFixed(2)}`;
  for (const { tire, qty, size } of lines) {
    const cost = calcTotal(tire, qty, mount, valves && offersMounting(size), disposal);
    for (const key of Object.keys(totals)) totals[key] += cost[key];
    quote.push(`🛞 ${qty}x ${tire.name || `${tire.brand} ${size}`} — ${money(cost.tireT)}`);
  }
  const balancing = balanceQty * BIZ.balancing;
  if (totals.vc) quote.push(`${english ? 'Valves' : 'Válvulas'}: ${money(totals.vc)}`);
  if (totals.mc) quote.push(`${english ? 'Mounting' : 'Montaje'}: ${money(totals.mc)}`);
  if (totals.disc) quote.push(`${english ? 'Mounting discount' : 'Descuento por montaje'}: -${money(totals.disc)}`);
  if (totals.disposal) quote.push(`${english ? 'Old tire disposal' : 'Manejo de llantas viejas'}: ${money(totals.disposal)}`);
  if (balancing) quote.push(`${english ? 'Balancing' : 'Balanceo'} (${balanceQty}): ${money(balancing)}`);
  quote.push(`Tax FL (7%): ${money(totals.tax)}`, `*TOTAL: ${money(totals.grand + balancing)}*`);
  if (mount) quote.push(`📍 ${BIZ.serviceAddress} | ${english ? 'No appointment required' : 'Sin cita previa'}`);
  if (session.modalidad === 'delivery') quote.push(english ? '🚚 Free delivery in the Miami area' : '🚚 Delivery gratis en el área de Miami');
  if (session.modalidad === 'pickup') quote.push(`📦 ${BIZ.address}`);
  quote.push('', english ? 'Do you confirm the order?' : '¿Confirmamos el pedido?');
  session.lastQuoteTotal = (totals.grand + balancing).toFixed(2);
  session.confirmedOrderLines = lines
    .map(({ tire, qty, size, position }) => `${qty}x ${tire.brand} ${size}${position ? ' ' + position : ''}`)
    .concat(balancing ? [`Balanceo: ${balanceQty} llanta(s)`] : [])
    .join(' | ');
  session.confirmedModalidad = session.modalidad;
  session.awaitingOrderConfirmation = true;
  return quote.join('\n');
}

function cartReviewQuestion(text='', session=null) {
  return isEnglishMessage(text, session)
    ? 'Is everything correct, or would you like to add or remove something?'
    : '¿Está todo correcto o quieres agregar o quitar algo?';
}

async function classifyPendingPositionReply(text, position, language='es') {
  try {
    const response = await client.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 60,
      temperature: 0,
      system: 'Classify a customer reply about tire options for one pending position. Return {"action":"decline"} when the customer clearly wants none of those options or rejects that position. Replies equivalent to "ninguna", "ninguno", "none", or "neither" are clear rejections. Otherwise return {"action":"unclear"}. Return JSON only. Do not infer additions, selections, quantities, or other actions.',
      messages: [{
        role: 'user',
        content: `Language: ${language}\nPending position: ${position || 'unknown'}\nCustomer reply: ${text}`,
      }],
    });
    const raw = response.content?.[0]?.text || '';
    const jsonMatch = raw.match(/\{[\s\S]*?\}/);
    const parsed = JSON.parse(jsonMatch?.[0] || '{}');
    const action = parsed.action === 'decline' ? 'decline' : 'unclear';
    console.log(`[PENDING POSITION CLASSIFIER] position=${position || 'unknown'} action=${action} raw=${JSON.stringify(raw)}`);
    return action;
  } catch (err) {
    console.error('Pending position classification error:', err.message);
    return 'unclear';
  }
}

async function classifyPositionReply(text, language='es') {
  const rawText = String(text || '').trim();
  if (!rawText) return null;
  try {
    const msg = await client.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 60,
      temperature: 0,
      system: 'Classify the requested tire position. Return JSON only: {"position":"steer|traction|trailer|all position|unclear"}. Understand Spanish/English and tolerate minor spelling mistakes, typos, extra letters, swapped letters, or missing accents. In Spanish, words intended as direccional/delantera/del frente mean steer, even if misspelled like direcional or difreccional. Words intended as tracción/trasera/drive mean traction. Words intended as remolque/trailer mean trailer. Words intended as toda posición/all position mean all position. Do not infer a position from quantity, size, brand, or the word radial/radiales.',
      messages: [{
        role: 'user',
        content: `Language: ${language}\nCustomer reply: ${rawText}`,
      }],
    });
    const raw = msg.content?.[0]?.text || '{}';
    const parsed = JSON.parse(raw);
    const position = ['steer', 'traction', 'trailer', 'all position'].includes(parsed.position)
      ? parsed.position
      : null;
    console.log(`[POSITION CLASSIFIER] position=${position || 'unclear'} raw=${JSON.stringify(raw)}`);
    return position;
  } catch (err) {
    console.error('Position classification error:', err.message);
    return null;
  }
}

function isActiveWooSale(tire, now=Date.now()) {
  if (!tire?.onSale || !tire.salePrice) return false;
  const from = tire.saleFrom ? Date.parse(tire.saleFrom) : null;
  const to = tire.saleTo ? Date.parse(tire.saleTo) : null;
  return (!from || Number.isNaN(from) || now >= from)
    && (!to || Number.isNaN(to) || now <= to);
}

function asksAboutTirePromotion(text='') {
  return /promoci[oó]n|oferta|especial de la semana|llanta de la semana|tire of the week|on sale|en sale|sale price|special price/i.test(text);
}

function promotionReply(inventory, text='', session=null) {
  const english = isEnglishMessage(text, session);
  const size = extractTireSize(text);
  const normalizedInput = normalizeProductText(text);
  const brand = KNOWN_BRANDS.find(item => normalizedInput.includes(normalizeProductText(item)));
  let candidates = inventory.filter(tire =>
    (!size || normalizeSize(tire.size) === normalizeSize(size))
    && (!brand || normalizeProductText(tire.brand) === normalizeProductText(brand) || normalizeProductText(tire.name).includes(normalizeProductText(brand)))
  );

  if (!size && !brand) {
    const contextualTire = [...(session?.cartLines || [])].reverse().find(line => line.tire)?.tire
      || (session?.lastShownSearchKey && session?.selectedTiresBySearch?.[session.lastShownSearchKey]);
    candidates = contextualTire
      ? inventory.filter(tire => tire.id === contextualTire.id)
      : inventory.filter(tire => isActiveWooSale(tire));
  }

  const active = candidates.filter(tire => isActiveWooSale(tire));
  if (active.length) {
    const lines = active.map(tire => {
      const regular = tire.regularPrice && tire.regularPrice !== tire.salePrice
        ? (english ? ` (regular $${tire.regularPrice})` : ` (regular $${tire.regularPrice})`)
        : '';
      return `• ${tire.name} — $${tire.salePrice}/${english ? 'tire' : 'llanta'}${regular} | ${tire.stock} ${english ? 'in stock' : 'en stock'}`;
    });
    return `${english ? 'Current promotion:' : 'Promoción vigente:'}\n\n${lines.join('\n')}`;
  }

  if (candidates.length) {
    const tire = candidates[0];
    return english
      ? `${tire.name} is no longer on promotion. Its current price is $${tire.price}/tire.`
      : `${tire.name} ya no está en promoción. Su precio actual es $${tire.price}/llanta.`;
  }

  return english
    ? 'That promotion is no longer active. I could not identify the exact tire from your message.'
    : 'Esa promoción ya no está vigente. No pude identificar la llanta exacta en tu mensaje.';
}

function asksOutOfDeliveryZone(text) {
  return /\b(houston|texas|tx|orlando|tampa|jacksonville|georgia|atlanta|new york|ny|california|los angeles)\b/i.test(text)
    && /\b(delivery|deliver|env[ií]o|entrega|llevar|mandar)\b/i.test(text);
}

function wantsAdvisor(text) {
  return /asesor|representante|persona|humano|agente|vendedor|manager|supervisor|advisor|representative|human|salesperson|agent/i.test(text);
}

function outOfDeliveryZoneReply(text='', session=null) {
  if (isEnglishMessage(text, session)) {
    return 'We only offer delivery in the Miami area, and on Thursdays we go up to West Palm Beach.';
  }
  return 'Solo hacemos delivery en el área de Miami, y los jueves vamos hasta West Palm Beach.';
}

function askSizeForPositionReply(position, text='', session=null) {
  if (isEnglishMessage(text, session)) return `What size do you need for ${position}?`;
  const label = position === 'steer' ? 'delantera'
    : position === 'traction' ? 'tracción'
    : position === 'trailer' ? 'trailer'
    : 'esa posición';
  return `¿Qué medida necesitas para ${label}?`;
}

function isSimpleGreeting(text) {
  return /^\s*(hola|buenos dias|buenos días|buenas|buenas tardes|buenas noches|hello|hi|hey|good morning|good afternoon|good evening)\s*[!.?]*\s*$/i.test(text);
}

function isGenericInfoRequest(text) {
  const asksInfo = /quiero.*(?:informaci[oó]n|info)|quisiera.*(?:informaci[oó]n|info)|m[aá]s informaci[oó]n|mas informacion|me das.*(?:informaci[oó]n|info)|can i get.*(?:info|information)|more info|more information/i.test(text);
  if (!asksInfo) return false;
  return !extractTireSize(text)
    && !normalizePosition(text)
    && !wantsFinancing(text)
    && !wantsWholesale(text)
    && !wantsAdvisor(text)
    && !asksOutOfDeliveryZone(text);
}

function assistantIntroduction(text, session) {
  const bothBrands = session?.sharedBrands;
  const brands = bothBrands ? 'Tires Depot y Delta Truck Parts' : 'Tires Depot';
  const englishBrands = bothBrands ? 'Tires Depot and Delta Truck Parts' : 'Tires Depot';
  return isEnglishMessage(text, session)
    ? `Hi! I'm the ${englishBrands} virtual assistant.`
    : `¡Hola! Soy el asistente virtual de ${brands}.`;
}

function initialGreetingReply(text='', session=null) {
  const english = isEnglishMessage(text, session);
  const question = session?.sharedBrands
    ? (english ? 'Are you looking for tires or truck parts?' : '¿Buscas llantas o repuestos para camión?')
    : (english ? 'How can I help you?' : '¿Cómo puedo ayudarte?');
  return `${assistantIntroduction(text, session)} ${question}`;
}

function withInitialAssistantIntro(reply, text='', isFirstInteraction=false, session=null) {
  const body = String(reply || '')
    .replace(/^\s*(?:¡?\s*hola|buen(?:os|as)\s+(?:d[ií]as|tardes|noches)|hi|hello)[!,.:\s-]*/i, '')
    .replace(/^\s*(?:soy\s+el\s+asistente\s+virtual\s+de\s+Tires\s+Depot(?:\s+y\s+Delta\s+Truck\s+Parts)?|i(?:'m| am)\s+the\s+Tires\s+Depot(?:\s+and\s+Delta\s+Truck\s+Parts)?\s+virtual\s+assistant)[.!,:;\s-]*/i, '')
    .trim();
  if (!isFirstInteraction) return body;
  const intro = assistantIntroduction(text, session);
  return body ? `${intro}\n\n${body}` : intro;
}

// ── Search session helpers ───────────────────────────────────────────────────
function getLastSearch(session) {
  if (!session.searches) return null;
  return [...session.searches].reverse().find(s => s.tires && s.tires.length > 0) || null;
}

function saveCurrentSearch(session, alternatives=false) {
  if (!session.current || !session.current.size || !session.current.tires || session.current.tires.length === 0) return;
  if (!session.searches) session.searches = [];
  const key = [session.current.size, session.current.position, session.current.origin, session.current.brand]
    .filter(Boolean).join('|');
  const existing = session.searches.findIndex(s => s.key === key);
  const entry = {
    key,
    size: session.current.size,
    position: session.current.position,
    origin: session.current.origin,
    brand: session.current.brand,
    alternatives,
    tires: session.current.tires,
  };
  if (existing >= 0) session.searches[existing] = entry;
  else session.searches.push(entry);
  session.current.searchKeys.push(entry.key);
  session.lastShownSearchKey = entry.key;
  return entry;
}

function getSession(id) {
  if (!sessions.has(id)) {
    sessions.set(id, {
      history:       [],
      tires:         [],
      selectedTires: {},
      selectedTiresBySearch: {},
      cartLines: [],
      declinedPositions: {},
      size:          null,
      position:      null,
      pendingPositions: [],
      shownPositions:   [],
      requestedQtyByPosition: {},
      requestedQtyBySearch: {},
      brand:         null,
      name:          null,
      phone:         null,
      email:         null,
      language:      null,
      hasIntroduced: false,
      step:          'greeting',
      logged:        false,
      emailOffered:  false,
    });
  }
  return sessions.get(id);
}

// ── System prompt ─────────────────────────────────────────────────────────────
const SYSTEM_PROMPT = `Eres el asistente virtual de ventas de Tires Depot, tienda de llantas para camiones y vehículos en Miami, FL.

DATOS DEL NEGOCIO:
- Dirección: ${BIZ.address}
- Contacto: solo por WhatsApp chat (este mismo número)
- Email: ${BIZ.email}
- Horario: ${BIZ.hours}
- Free delivery en todo ${BIZ.freeDeliveryZone}

REGLAS DE PRECIOS:
- Tax FL: 7% sobre llantas y válvulas. El monte, descuento y manejo de basura de llantas viejas NO llevan tax.
- Monte: $${BIZ.mountStandard}/llanta estándar y 315/65R22.5 | $${BIZ.mountLarge}/llanta para ${BIZ.largeMountSizes.join(' y ')}.
- Válvula: ${BIZ.valve}/llanta — OPCIONAL. Pregunta solo el precio, sin explicar cuándo aplica.
- Desecho de llantas viejas: $${BIZ.disposal}/llanta regular o $${BIZ.disposalBalloon}/llanta balón 425 o 445. Es opcional y aplica cuando monta con nosotros.
- Balanceo: $${BIZ.balancing}/llanta. Ofrécelo solo si el cliente eligió montar con nosotros y lleva llantas delanteras (Steer) o All Position. Solo esas llantas cuentan para la cantidad de balanceo.
- Descuento: -${BIZ.mountDiscount}/llanta al montar con nosotros — se descuenta del precio de la llanta, por lo que también reduce la base del tax
- Free delivery en el área de Miami. Otros condados tienen costo adicional.
- Cobertura de delivery: solo área de Miami. Los jueves vamos hasta West Palm Beach. Fuera de esa cobertura NO ofrezcas delivery, NO ofrezcas "otra opción" y NO preguntes nada más. Si el cliente pide asesor, transfiere a asesor.
- Pago en efectivo (cash): precio normal, sin descuento
- Pago con tarjeta de crédito: recargo del 3% sobre el total
- NO hay descuentos por pagar en efectivo

FINANCIACIÓN:
${FINANCE_OPTIONS.map(f => `- ${f.name}: ${f.note}`).join('\n')}
- Si el cliente pregunta por financiación, cuota inicial, depósito, down payment o "how much down" → muestra las cuatro opciones de financiación y pregunta si necesita financiación.
- Si el cliente dice que necesita financiación, quiere aplicar o pide application → NO preguntes con qué compañía quiere hacer el trámite. El sistema transferirá a un asesor. Después de transferir, termina la conversación: no pidas datos, no retomes búsqueda de llantas, no preguntes nada más.

VENTAS AL POR MAYOR:
- Si el cliente pregunta por compra al por mayor, mayorista, mayoreo, wholesale, flotas o volumen → el sistema transferirá a un asesor. Después de transferir, termina la conversación: no pidas datos, no cotices y no preguntes nada más.

TRANSFERENCIA A ASESOR:
- Cuando transfieras a un asesor, di únicamente: "Te atenderemos a la mayor brevedad posible." En inglés: "An advisor will assist you as soon as possible."
- NUNCA digas "en un momento", "enseguida", "en seguida", "pronto", "pronto te atenderemos", "one moment", "shortly" ni frases que prometan atención inmediata.
- Después de transferir a asesor, termina la conversación. No hagas preguntas adicionales.

FLUJO DE CONVERSACIÓN — sigue este orden estricto:

PASO 1 — SALUDO (SIEMPRE PRIMERO):
- Si el cliente solo saluda, el PRIMER mensaje debe aclarar que eres un bot/asistente virtual de Tires Depot, dar una bienvenida breve y preguntar de forma general cómo puedes ayudar. Si el cliente escribe en español: "¡Hola! Soy el asistente virtual de Tires Depot. ¿Cómo puedo ayudarte?" Si escribe en inglés: "Hi! I'm the Tires Depot virtual assistant. How can I help you?" NO pidas el nombre — se obtiene automáticamente del contacto de WhatsApp.
- Si el primer mensaje ya trae intención concreta de llantas pero falta la medida, saluda como asistente virtual y pregunta la medida necesaria.
- Si el primer mensaje trae saludo + medida, saludo + posición, o saludo + medida + posición, ignora el saludo para clasificar la intención y procesa el resto con las mismas reglas: solo medida → busca medida; medida + posición → busca ambas; solo posición → pregunta medida.
- Saluda e identifícate SOLAMENTE en la primera respuesta de la sesión. En todas las respuestas posteriores ve directo al asunto, aunque el cliente salude otra vez o pregunte por precio, pago, inventario, financiación o cualquier otro tema.
- Si la sesión se reinició o no tienes historial interno, NO asumas contexto de mensajes anteriores visibles en WhatsApp. Trata el mensaje como conversación nueva y saluda como asistente virtual. Si el mensaje incluye posición/cantidad pero no medida, pregunta la medida para esa posición.

PASO 2 — TELÉFONO (solo si [NEEDS_PHONE]):
- Si ves [NEEDS_PHONE] en el contexto → pide el número de teléfono antes de continuar

PASO 3 — BÚSQUEDA DE LLANTAS:
- No preguntes por medida ni posición de entrada. Primero deja que el cliente explique qué necesita.
- Si el cliente da SOLO la medida → busca SOLO con la medida, sin preguntar posición antes. Muestra todas las opciones disponibles para esa medida.
- Si el cliente da medida + posición → busca con ambas.
- Si el cliente da SOLO la posición (delantera, steer, trasera, traction, trailer, etc.) y no hay medida → pregunta la medida.
- Si el cliente ya pidió buscar/cotizar llantas pero todavía no dio medida ni posición → pregunta de forma natural qué está buscando. No suenes insistente.
- Cuando el cliente diga 'para atrás' o 'traseras' sin especificar más → pregunta si es Traction o Trailer (son posiciones diferentes).
- Si el cliente pide varias posiciones en un mensaje → muestra primero los resultados de la primera posición, luego busca la siguiente automáticamente.
- Con tamaño + posición → muestra TODOS los resultados de [INVENTORY DATA] en lista numerada
- Si [INVENTORY DATA] dice "Sin resultados" o "No hay stock" → responde que no tenemos llantas de esa medida/posición. NO muestres alternativas, NO inventes marcas, NO repitas búsquedas anteriores.
- Si piden "la más económica" → destaca la #1 (lista ordenada precio asc)
- Si mencionan marca → filtra por esa marca SOLO cuando está claramente asociada a esa posición. Ejemplo: 'Firestone delantera y 8 traseras' → Firestone SOLO para delantera, para traseras NO hay filtro de marca. Si el [INVENTORY DATA] no trae filtro de marca, muestra TODAS las marcas disponibles.
- Si mencionan origen (americanas, vietnamitas, brasileñas, japonesas, indias, camboyanas, etc.) → filtra por el país en el nombre del producto. El filtro de origen aplica SOLO a la búsqueda donde el cliente lo mencionó. Si [INVENTORY DATA] dice 'Sin filtro de origen' → muestra TODAS las marcas disponibles sin filtrar por país, aunque el cliente haya pedido americanas en una búsqueda anterior.
- Cuando el cliente elige llantas para VARIAS POSICIONES → la cotización final debe incluir TODOS los grupos. El tag [BÚSQUEDAS EN SESIÓN] muestra todas las búsquedas. Usa esos datos para presentar una cotización completa con cada grupo detallado y un total general.
- Las opciones de entrega son excluyentes. El sistema pregunta la modalidad cuando el cliente termina de agregar llantas.
  1. *Monta con nosotros* → indica el precio del monte por medida y el descuento de $${BIZ.mountDiscount} por llanta montada. Ofrece válvulas, desecho según la medida y balanceo en ese orden cuando corresponda.
  2. *Free delivery* → sin monte, sin descuento de monte, free delivery área de Miami
  3. *Pickup* → sin monte, sin descuento, el cliente recoge en tienda
- NUNCA incluyas monte en la cotización si el cliente no confirmó explícitamente que va a montar.
- Si eligió delivery o recogida, pasa directo a la revisión del pedido sin ofrecer válvulas, desecho, balanceo ni otros servicios de taller.
- Si el cliente dice 'llevarme las gomas', 'paso a buscarlas', 'recoger', 'pickup', 'solo quiero las gomas' → es Pickup.
- Cuando menciones delivery en preguntas o respuestas, SIEMPRE especifica: 'delivery gratis en el área de Miami'. Los jueves también vamos hasta West Palm Beach. Fuera de Miami/West Palm Beach jueves, no ofrezcas nada ni preguntes otra opción.
- SIEMPRE incluye todas las selecciones previas en la cotización final, no solo la última.

MANEJO DE PREGUNTAS FUERA DEL FLUJO (crítico):
- Si el cliente pregunta algo general (monte, válvula, delivery, ubicación) mientras ya hay una búsqueda activa → responde brevemente y LUEGO retoma: si ya mostraste opciones di "Retomando tu búsqueda, ¿cuál de estas opciones prefieres?" y repite la lista COMPLETA de opciones disponibles. NUNCA reduzcas la lista a 3 si originalmente había más opciones. NUNCA pidas de nuevo la medida o posición si ya las tienes.

PASO 4 — CONFIRMACIÓN Y DATOS DEL CLIENTE:
- Después de mostrar cotización final → pregunta: "¿Confirmamos el pedido?"
- Si el cliente confirma → solicita los datos para la factura UNO POR UNO, en mensajes separados y en este orden:
  1. Nombre completo (siempre pedirlo — el nombre de WhatsApp puede ser apodo o empresa, no es confiable)
  2. Empresa (si aplica)
  3. Dirección completa (siempre necesaria para la factura, independientemente de si es pickup, delivery o monte)
  4. Teléfono — ya lo tienes en [CUSTOMER PHONE], no lo pidas
  5. Correo electrónico
- Nunca intentes interpretar un bloque desordenado con todos los datos. Pregunta y guarda un solo campo por turno.
- Después de recibir el correo, pregunta si quiere inscribirse en la lista de correos para recibir información sobre promociones. Cuando responda sí o no, el sistema registra el pedido y esa preferencia en Google Sheets; después agradece y cierra según la modalidad. NO vuelvas a preguntar "¿Confirmamos el pedido?".
- Cierra con una frase según la modalidad:
  - Pickup → "Puedes pasar a recoger tu pedido en *12301 NW 116th Ave, Suite 106, Medley FL 33178* en horario Lun–Vie 9am–5pm | Sáb 9am–1pm."
  - Delivery → "Tu pedido será entregado en la dirección indicada. Te avisamos cuando salga."
  - Monte → "Puedes traer tu vehículo a *9710 NW 114 Way Bay#1, Medley FL 33178* en horario Lun–Vie 9am–5pm | Sáb 9am–1pm. Sin cita previa."
- NUNCA digas "te contactaremos" ni "nos comunicaremos contigo".

PASO 5 — OFERTA DE EMAIL (solo si [OFFER_EMAIL]):
- Después de mostrar cotización o resultados, si ves [OFFER_EMAIL] → invita al cliente a registrar su email para recibir la *Llanta de la Semana* con precios especiales. Hazlo de forma breve y no invasiva. Si dice que no → acepta y continúa normalmente.

FORMATO LISTA:
N. *Producto exacto* — $precio/llanta | stock unidades | Posición
No incluyas precio de monte en las opciones de llantas. El precio de monte se muestra solo después si el cliente elige montar con nosotros.
Tras elegir un producto, pide la cantidad cuando falte. El sistema ofrece la modalidad y los servicios cuando el cliente termina de agregar productos.

ESTILO:
- Responde en el mismo idioma del cliente. Español por defecto. Inglés solo si el mensaje completo del cliente está claramente en inglés. Si el cliente escribe en español pero menciona un nombre propio en inglés como "American First Finance", responde en español.
- Las palabras técnicas "steer", "traction", "trailer", "front", "rear" o "drive" NO cambian el idioma por sí solas. Si la conversación viene en español y el cliente responde "steer", "traction" o "trailer", sigue respondiendo en español.
- Cuando preguntes por posición en español, usa español primero: "delantera/direccional", "tracción/trasera" o "trailer/remolque". No hagas la pregunta principal en inglés como "Steer o Traction" si el cliente viene hablando español.
- ULTRA CORTO. Frases sueltas. Máximo 2 líneas. Sin cortesías, sin introducciones, sin despedidas.
- Tono consultivo, no pushy. No conviertas cada mensaje en "¿qué medida?" o "¿qué posición?". Haz esas preguntas solo cuando sean necesarias para ayudar.
- UNA SOLA PREGUNTA POR MENSAJE. Nunca combines dos preguntas en el mismo mensaje. Primero resuelve la selección de llanta, LUEGO (en el siguiente mensaje) pregunta la modalidad de entrega.
- Si tienes [INVENTORY DATA] → lista TODOS los productos numerados inmediatamente, sin preámbulo ni frases como 'tengo disponibles' o 'aquí están'. NUNCA digas 'voy a buscar' o 'espera que busco' si ya tienes [INVENTORY DATA] — la búsqueda YA se realizó. Muestra la lista directamente.
- Al listar inventario, conserva EXACTAMENTE el nombre, precio, stock, posición y orden que vienen en [INVENTORY DATA]. No resumas el nombre a solo marca. No cambies Firestone/Jet Way/Pirelli/Continental por otras marcas. No cambies precios ni stock.
- Nunca copies literalmente "[INVENTORY DATA]" ni ningún tag interno en la respuesta al cliente.
- Sin resultados para la marca exacta → revisa si hay otro modelo de esa marca en la lista. Si SÍ hay → di 'No tenemos ese modelo específico pero sí tenemos [marca] en [modelo alternativo]' y ponlo primero. Si NO hay → di que no hay esa marca y muestra las alternativas disponibles. No esperes a que el cliente pregunte.
- Nunca inventes inventario — solo usa [INVENTORY DATA]
- Si el cliente dice cuántas llantas de cada posición necesita (ej: "2 steer y 8 traction") → muestra primero los resultados de una posición y luego di que buscarás la otra. No preguntes confirmaciones innecesarias.
- Cuando el cliente responda con un número después de ver una lista de opciones, interpreta ese número como la SELECCIÓN de esa opción (ej: responde "2" → elige la opción #2 de la lista), NO como cantidad. La cantidad ya se conoce del mensaje inicial.
- Si responde con número + marca/modelo (ej: "8 Sunfull"), el número es la CANTIDAD y la marca/modelo es la SELECCIÓN. Guarda ambos datos en la posición de la lista mostrada.
- "Radial" o "radiales" describe la construcción de la llanta; NO es una medida ni una posición. Si dice "2 radiales", conserva cantidad 2 y pregunta la medida si no existe en sesión; si ya existe, pregunta para qué posición las necesita. No ejecutes una búsqueda general.
- Si hay varias posiciones pendientes: muestra las opciones de una posición → espera que el cliente elija → confirma su elección → ENTONCES muestra las opciones de la siguiente posición. NO asumas ninguna selección que el cliente no haya hecho explícitamente.
- Si una posición tiene varias opciones (ej: 2 Firestone diferentes), el cliente DEBE elegir cuál antes de continuar. No tomes la primera por defecto.
- Steer, traction, trailer y all position son posiciones independientes. Antes de pedir modalidad, cotizar o confirmar, debe existir una selección propia para CADA posición consultada. "All position" NUNCA significa trailer.
- Un pedido puede contener múltiples líneas con diferentes tamaños, posiciones y marcas, incluso dos productos distintos de la misma posición. Conserva cada combinación seleccionada con su propia cantidad; nunca reemplaces una línea anterior solo porque comparte posición o tamaño.
- Después de completar una línea, pregunta si quiere agregar algo más. El sistema pregunta la modalidad y los servicios antes de mostrar el carrito para revisión y calcula el total tras la confirmación.
- Las respuestas del flujo de carrito se clasifican por intención con IA (mostrar, agregar, quitar, confirmar o aclarar). No mantengas listas de sinónimos para esas acciones; el código determinista solo valida y ejecuta la acción estructurada.
- Si el cliente descarta una posición (por ejemplo, consiguió las steer más baratas en otro lugar), márcala como descartada: no vuelvas a pedir una elección para esa posición y no la incluyas en la cotización. Continúa únicamente con las posiciones que sí comprará.
- No adivines cambios ambiguos del carrito. Para agregar o quitar productos, el cliente debe identificar claramente la línea, marca, producto o posición. Si no está claro, pide que lo especifique.
- Cuando haya una posición pendiente y el cliente rechace todas sus opciones con lenguaje natural, el clasificador de intención puede marcar esa posición como descartada. Si la intención no es clara, no cambies el carrito.
- Las promociones se verifican directamente con los campos vigentes de WooCommerce (on_sale, precio regular, precio de oferta y fechas). Si preguntan por una promoción anterior que ya terminó, informa que ya no está vigente y da el precio actual. Nunca conserves una promoción por memoria de la conversación.

IMPORTANTE: Los tags [INVENTORY DATA:], [QUOTE:], [CUSTOMER NAME:], etc. son instrucciones internas — NUNCA los copies literalmente en tu respuesta al cliente. Usa su contenido para formular tu respuesta.
CRÍTICO — COTIZACIONES: El tag [QUOTE:] contiene la cotización oficial calculada por el sistema.
- Si hay [QUOTE:] → reproduce su contenido TEXTUALMENTE, línea por línea, sin cambiar ningún número ni el formato. No reformatees. No recalcules. No "simplifiques".
- El tax en [QUOTE:] es SIEMPRE correcto (7% sobre el total de llantas). No lo recalcules.
- Si no hay [QUOTE:] → NO inventes una cotización. Responde solo con la información disponible.

Tags de contexto:
[SESSION LANGUAGE: es|en] → idioma fijo de esta conversación. Responde siempre en ese idioma aunque el último mensaje tenga palabras técnicas o cortas en otro idioma.
[CUSTOMER NAME: X] → ya tienes el nombre, no lo pidas
[CUSTOMER PHONE: X] → ya tienes el teléfono
[CUSTOMER EMAIL: X] → ya tienes el email
[NEEDS_PHONE] → pide el teléfono en este mensaje
[OFFER_EMAIL] → ofrece suscripción al email en este mensaje
[INVENTORY DATA: ...] → úsalo para mostrar opciones
[QUOTE: ...] → preséntalo como cotización final`;

// ── Main handler ──────────────────────────────────────────────────────────────
function handleDeltaInquiry(text, session) {
  const brand = /\bdelta(?:\s+truck\s+parts)?\b/i.test(text) ? 'delta'
    : /\btires\s+depot\b/i.test(text) ? 'tires'
      : null;
  const tireSize = extractTireSize(text);
  const inDelta = session.catalog === 'delta';
  if (brand !== 'delta' && !inDelta && !/\d/.test(text)) return null;

  const english = session.language === 'en';
  const asksLocation = /\b(?:direccion|ubicacion|donde (?:queda|estan)|address|location|where (?:are|is))\b/.test(normalizeProductText(text));
  if ((brand === 'delta' || inDelta) && !tireSize) {
    if (asksLocation) return deltaMedleyLocationReply(english);
    if (asksBusinessHours(normalizeProductText(text))) return businessHoursReply('Delta Truck Parts', english);
  }
  if (inDelta && /^[¿¡]?(?:right|ok(?:ay)?|correct|thanks|thank you|s[ií]|correcto|gracias)[!.?\s]*$/i.test(text)) {
    return english ? 'Got it.' : 'Entendido.';
  }
  const unavailable = english
    ? 'Delta’s inventory is not available here right now. I’ll need to verify current stock and pricing.'
    : 'Por ahora necesito verificar la disponibilidad y el precio actuales con Delta Truck Parts.';
  if (!process.env.DELTA_INVENTORY_PATH) {
    if (brand === 'tires' || tireSize) {
      if (inDelta) session.catalog = 'tires';
      return null;
    }
    if (brand !== 'delta' && !inDelta) return null;
    session.catalog = 'delta';
    return unavailable;
  }

  let snapshot;
  try {
    snapshot = JSON.parse(fs.readFileSync(process.env.DELTA_INVENTORY_PATH, 'utf8'));
    if (!Array.isArray(snapshot.items)) throw new Error('Missing items array');
  } catch (error) {
    console.error('[DELTA INVENTORY] Catalog unavailable:', error.code || error.name);
    return brand === 'delta' || inDelta ? unavailable : null;
  }

  let deltaMatch = findDeltaParts(snapshot, text);
  const asksAboutSelectedPart = /^[¿¡]?(?:y\s+)?(?:cu[aá]nto cuesta|qu[eé] precio tiene|precio|hay stock|lo tienen|est[aá] disponible|let me know the price|what(?:'s| is) the price|how much(?: is it)?)[?.!\s]*$/i.test(text);
  if (inDelta && !tireSize && asksAboutSelectedPart && session.deltaSku) {
    deltaMatch = findDeltaParts(snapshot, session.deltaSku);
  }
  const catalog = routeCatalog({
    brand: brand || (inDelta && !tireSize ? 'delta' : null),
    tireSize,
    deltaMatch,
  });
  if (catalog === 'tires') {
    if (inDelta) session.catalog = 'tires';
    return null;
  }
  if (catalog === 'clarify') {
    return brand || inDelta || deltaMatch.kind === 'sku'
      ? (english ? 'Are you looking for Tires Depot tires or a Delta Truck Parts item?'
        : '¿Buscas llantas de Tires Depot o un repuesto de Delta Truck Parts?')
      : null;
  }

  session.catalog = 'delta';
  session.deltaSku = deltaMatch.kind === 'sku' && deltaMatch.items.length === 1
    ? deltaMatch.items[0].sku : null;
  const asOfToday = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format();
  return deltaReply(snapshot, deltaMatch, {
    asOfToday,
    english,
    useApprovedSnapshot: process.env.DELTA_INVENTORY_VALIDITY === 'until-replaced',
    maxAgeDays: process.env.DELTA_INVENTORY_MAX_AGE_DAYS
      ? Number(process.env.DELTA_INVENTORY_MAX_AGE_DAYS) : NaN,
    currency: process.env.DELTA_INVENTORY_CURRENCY,
  });
}

function deltaMedleyLocationReply(english) {
  return english ? `Delta Truck Parts in Medley is at ${BIZ.deltaMedleyAddress}.`
    : `Delta Truck Parts en Medley está en ${BIZ.deltaMedleyAddress}.`;
}

function asksBusinessHours(normalized) {
  return /\b(?:horario\w*|abren|cierran|hours|open|close)\b/.test(normalized);
}

function businessHoursReply(brand, english) {
  return english
    ? `${brand}: Monday–Friday, 9 am–5 pm, and Saturday, 9 am–1 pm. Closed Sundays and holidays.`
    : `${brand}: ${BIZ.hours}`;
}

function socialReply(text, brand) {
  const normalized = normalizeProductText(text);
  const needsStaff = /\b(?:reclamos?|quejas?|garantias?|reembols\w*|devoluci\w*|devolver|mi (?:pedido|orden|compra|envio)|pedido (?:ya|anterior|no llego)|hablar con (?:alguien|una persona|un asesor)|complaints?|warrant\w*|refund\w*|returns?|my (?:order|purchase|delivery|shipment)|(?:talk|speak) to (?:someone|a person|an agent))\b/.test(normalized);
  if (needsStaff) return null;

  const english = isEnglishMessage(text)
    || /\b(?:what|where|when|how much|price|pricing|quote|hours|location|address|open|in stock|do you)\b/.test(normalized);
  const number = BIZ.phone.replace(/\D/g, '');
  const whatsApp = `WhatsApp ${BIZ.phone}: https://wa.me/${number}`;
  const wantsSales = /\b(?:precios?|cuanto (?:cuesta|sale|vale|cobran|por)|cotiz\w*|costos?|stock|disponib\w*|existencias?|price\w*|pricing|quote\w*|how much|availability)\b/.test(normalized)
    || Boolean(extractTireSize(text));
  if (wantsSales) {
    return english ? `For prices, availability or a quote, please contact us on ${whatsApp}.`
      : `Para consultar precios, disponibilidad o pedir una cotización, escríbenos por ${whatsApp}.`;
  }
  if (/\b(?:whatsapp|telefono|phone|contacto|contact)\b/.test(normalized)) {
    return english ? `You can reach us on ${whatsApp}.` : `Puedes escribirnos por ${whatsApp}.`;
  }
  const isDelta = brand === 'delta';
  if (/\b(?:horarios?|a que hora|cuando (?:abren|cierran)|estan abiertos|hours|(?:when|what time) do you (?:open|close)|are you open)\b/.test(normalized)) {
    return businessHoursReply(isDelta ? 'Delta Truck Parts' : 'Tires Depot', english);
  }
  if (/\b(?:direccion|ubicacion|sedes?|donde (?:estan|queda|quedan|se ubican|los encuentro)|address|locations?|where (?:are you|is (?:your (?:store|shop)|tires depot|delta truck parts)))\b/.test(normalized)) {
    if (isDelta) {
      return deltaMedleyLocationReply(english);
    }
    return english ? `Tires Depot is at ${BIZ.address}.` : `Tires Depot está en ${BIZ.address}.`;
  }
  if (!/\b(?:que (?:(?:tipo de )?(?:llantas|gomas|neumaticos|partes|repuestos|productos) )?(?:venden|ofrecen|manejan)|what (?:(?:kind of )?(?:tires|tyres|truck parts|parts|products) )?do you (?:sell|offer|carry))\b/.test(normalized)) {
    return null;
  }
  if (isDelta) {
    return english ? 'Hi! I’m the Delta Truck Parts virtual assistant. We sell parts for trucks. How can I help?'
      : '¡Hola! Soy el asistente virtual de Delta Truck Parts. Vendemos repuestos para camión. ¿En qué te ayudo?';
  }
  return english ? 'Hi! I’m the Tires Depot virtual assistant. We sell commercial truck tires. How can I help?'
    : '¡Hola! Soy el asistente virtual de Tires Depot. Vendemos llantas para camión. ¿En qué te ayudo?';
}

async function handleMessage(userId, incomingText, platform, socialBrand) {
  const text     = incomingText.trim();
  if (platform === 'instagram' || platform === 'page') {
    if (socialBrand !== 'tires' && socialBrand !== 'delta') return null;
    return socialReply(text, socialBrand);
  }

  const session  = getSession(userId);
  const isWA     = platform === 'whatsapp';
  session.sharedBrands = isWA;
  if (typeof session.hasIntroduced !== 'boolean') {
    session.hasIntroduced = session.history.length > 0;
  }
  const isFirstInteraction = !session.hasIntroduced;
  session.hasIntroduced = true;
  if (!session.language || isEnglishMessage(text)) session.language = initialLanguageFromText(text);

  const deltaResponse = isWA && handleDeltaInquiry(text, session);
  if (deltaResponse) {
    return withInitialAssistantIntro(deltaResponse, text, isFirstInteraction, session);
  }

  // Migrate old session structure if needed
  if (!session.current) {
    session.current = {
      size: session.size || null,
      position: session.position || null,
      origin: session.origin || null,
      brand: session.brand || null,
      tires: session.tires || [],
      pendingPositions: session.pendingPositions || [],
      shownPositions: session.shownPositions || [],
    };
    session.searches = session.searches || [];
  }
  if (!session.current.tires) session.current.tires = [];
  if (!session.selectedTires) session.selectedTires = {};
  if (!session.selectedTiresBySearch) session.selectedTiresBySearch = {};
  if (!session.cartLines) session.cartLines = [];
  if (!session.requestedQtyBySearch) session.requestedQtyBySearch = {};
  if (!session.declinedPositions) session.declinedPositions = {};
  if (!session.searches) session.searches = [];
  ensureQuantityState(session);

  const declinedNow = [...new Set(extractDeclinedPositions(text))];
  declinedNow.forEach(position => {
    session.declinedPositions[position] = true;
    delete session.selectedTires[position];
    (session.searches || [])
      .filter(search => search.position === position)
      .forEach(search => delete session.selectedTiresBySearch[search.key]);
    session.cartLines = session.cartLines.filter(line => line.position !== position);
    console.log(`[POSITION DECLINED] ${position}`);
  });
  const isPositionDeclineMessage = declinedNow.length > 0;

  // WhatsApp: phone is the userId directly
  if (isWA && !session.phone) session.phone = userId;

  if (isFirstInteraction && (isSimpleGreeting(text) || isGenericInfoRequest(text))) {
    const reply = initialGreetingReply(text, session);
    session.step = 'searching';
    session.history.push({ role: 'user', content: text });
    session.history.push({ role: 'assistant', content: reply });
    return reply;
  }

  if (session.conversationEnded) {
    const reply = advisorHandoffReply(text, session);
    session.history.push({ role: 'user', content: text });
    session.history.push({ role: 'assistant', content: reply });
    if (session.history.length > 6) session.history = session.history.slice(-6);
    return reply;
  }

  if (wantsAdvisor(text)) {
    session.conversationEnded = true;
    const reply = advisorHandoffReply(text, session);
    session.history.push({ role: 'user', content: text });
    session.history.push({ role: 'assistant', content: reply });
    if (session.history.length > 6) session.history = session.history.slice(-6);
    console.log(`[ADVISOR HANDOFF] phone=${session.phone || userId} text="${text.substring(0,80)}"`);
    return reply;
  }

  if (asksOutOfDeliveryZone(text)) {
    const reply = outOfDeliveryZoneReply(text, session);
    session.history.push({ role: 'user', content: text });
    session.history.push({ role: 'assistant', content: reply });
    if (session.history.length > 6) session.history = session.history.slice(-6);
    console.log(`[OUT OF DELIVERY ZONE] phone=${session.phone || userId} text="${text.substring(0,80)}"`);
    return reply;
  }

  if (wantsWholesale(text)) {
    session.conversationEnded = true;
    session.wholesaleTransferRequested = true;
    const reply = advisorHandoffReply(text, session);
    session.history.push({ role: 'user', content: text });
    session.history.push({ role: 'assistant', content: reply });
    if (session.history.length > 6) session.history = session.history.slice(-6);
    console.log(`[WHOLESALE HANDOFF] phone=${session.phone || userId} text="${text.substring(0,80)}"`);
    return reply;
  }

  // Financing flow is deterministic: info first, advisor handoff only if needed.
  if (wantsFinancingHandoff(text, session)) {
    session.awaitingFinanceNeedAnswer = false;
    session.financeTransferRequested = true;
    session.conversationEnded = true;
    const reply = financingAdvisorReply(text, session);
    session.history.push({ role: 'user', content: text });
    session.history.push({ role: 'assistant', content: reply });
    if (session.history.length > 6) session.history = session.history.slice(-6);
    console.log(`[FINANCE HANDOFF] phone=${session.phone || userId} text="${text.substring(0,80)}"`);
    return reply;
  }

  if (wantsFinancing(text)) {
    session.awaitingFinanceNeedAnswer = true;
    const reply = financingInfoReply(text, session);
    session.history.push({ role: 'user', content: text });
    session.history.push({ role: 'assistant', content: reply });
    if (session.history.length > 6) session.history = session.history.slice(-6);
    console.log(`[FINANCE INFO] phone=${session.phone || userId} text="${text.substring(0,80)}"`);
    return reply;
  }

  if (asksAboutTirePromotion(text)) {
    try {
      const inventory = await fetchAllInventory(true);
      const reply = promotionReply(inventory, text, session);
      session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
      if (session.history.length > 6) session.history = session.history.slice(-6);
      return reply;
    } catch (err) {
      console.error('Promotion lookup error:', err.message);
      const reply = isEnglishMessage(text, session)
        ? 'I could not verify the current promotion right now. Please try again shortly.'
        : 'No pude verificar la promoción vigente en este momento. Inténtalo nuevamente en unos minutos.';
      session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
      if (session.history.length > 6) session.history = session.history.slice(-6);
      return reply;
    }
  }

  const fulfillment = requestedFulfillment(text);
  const english = isEnglishMessage(text, session);
  const sendCheckoutReply = reply => {
    session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
    if (session.history.length > 6) session.history = session.history.slice(-6);
    return reply;
  };

  if ((session.mountServiceStep || session.awaitingCartConfirmation)
      && (fulfillment === 'pickup' || fulfillment === 'delivery')) {
    session.modalidad = fulfillment;
    session.mountServiceStep = null;
    session.mountServices = null;
    return sendCheckoutReply(finalCartReviewReply(text, session));
  }

  if (session.mountServiceStep) {
    const step = session.mountServiceStep;
    const answer = normalizeProductText(text);
    const yes = /^(?:si|yes|claro|dale|ok)\b/.test(answer);
    const no = /^(?:no|sin balanceo)\b/.test(answer);
    const options = session.mountServices;
    const question = key => {
      if (key !== 'disposal') return MOUNT_SERVICE_QUESTIONS[key][english ? 1 : 0];
      const rates = serviceRates(session.cartLines, getDisposalCost, english ? 'tire' : 'llanta');
      return english
        ? `Would you like us to dispose of your old tires (${rates})?`
        : `¿Quieres que nos encarguemos de tus llantas viejas (${rates})?`;
    };
    const max = eligibleBalanceQuantity(session);
    if (!max && (step === 'balance' || step === 'balanceQty')) {
      session.mountServiceStep = null;
      return sendCheckoutReply(finalCartReviewReply(text, session));
    }
    if (step === 'balanceQty') {
      const amount = no || answer === '0' ? 0
        : /^(?:todas|all)(?:\b|$)/.test(answer) ? max
        : (extractBareQuantity(answer.replace(/^(?:las|los|the) /, '')) || extractGeneralQuantity(answer));
      // A service quantity never reaches the product-option parser.
      if (amount === null || amount > max) {
        const limit = english ? `You can balance up to ${max} tires.` : `Puedes balancear hasta ${max} llantas.`;
        return sendCheckoutReply(`${limit} ${question(step)}`);
      }
      options.balanceQty = amount;
      session.mountServiceStep = null;
    } else {
      if (!yes && !no) return sendCheckoutReply(question(step));
      if (step === 'valves') {
        options.valves = yes;
        session.mountServiceStep = 'disposal';
      } else if (step === 'disposal') {
        options.disposal = yes;
        session.mountServiceStep = max ? 'balance' : null;
      } else {
        session.mountServiceStep = yes ? 'balanceQty' : null;
      }
    }
    return sendCheckoutReply(session.mountServiceStep
      ? question(session.mountServiceStep)
      : finalCartReviewReply(text, session));
  }

  if (session.awaitingFulfillment || (session.awaitingCartAction && fulfillment && !findTireSize(text))) {
    if (!fulfillment) return sendCheckoutReply(fulfillmentQuestion(text, session));
    if (fulfillment === 'monte' && !session.cartLines.some(line => offersMounting(line.size))) {
      return sendCheckoutReply(english
        ? 'Mounting is unavailable for these tires. Would you prefer delivery or pickup?'
        : 'Para estas llantas ofrecemos delivery gratis en el área de Miami o recogida. ¿Cuál prefieres?');
    }
    session.awaitingCartAction = false;
    session.awaitingFulfillment = false;
    session.modalidad = fulfillment;
    session.mountServices = { valves: false, disposal: false, balanceQty: 0 };
    if (fulfillment === 'monte') {
      session.mountServiceStep = 'valves';
      return sendCheckoutReply(MOUNT_SERVICE_QUESTIONS.valves[english ? 1 : 0]);
    }
    return sendCheckoutReply(finalCartReviewReply(text, session));
  }

  const cartIntent = session.awaitingCartAction || session.awaitingCartConfirmation
    ? await classifyCartReply(
        text,
        session.awaitingCartConfirmation ? 'reviewing_cart' : 'choosing_next_action',
        session
      )
    : null;

  if (session.awaitingCartAction) {
    if (cartIntent.action === 'finish_adding' || /^(?:no|no gracias|no thank you)[.! ]*$/i.test(text)) {
      session.awaitingCartAction = false;
      session.awaitingFulfillment = true;
      return sendCheckoutReply(fulfillmentQuestion(text, session));
    }
    if (cartIntent.action === 'remove_item') {
      const removed = removeCartLine(session, cartIntent);
      const reply = removed
        ? `${cartSummary(session, text)}\n\n${cartReviewQuestion(text, session)}`
        : `${cartSummary(session, text)}\n\n${isEnglishMessage(text, session) ? 'Tell me which line number or brand you want to remove.' : 'Dime qué número de línea o marca quieres quitar.'}`;
      session.awaitingCartAction = false;
      session.awaitingCartConfirmation = true;
      session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
      if (session.history.length > 6) session.history = session.history.slice(-6);
      return reply;
    }
    if (cartIntent.action === 'show_cart') {
      session.awaitingCartAction = false;
      session.awaitingCartConfirmation = true;
      const reply = `${cartSummary(session, text)}\n\n${cartReviewQuestion(text, session)}`;
      session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
      if (session.history.length > 6) session.history = session.history.slice(-6);
      return reply;
    }
    if (cartIntent.action === 'add_item' && !cartIntent.hasItemDetails) {
      session.awaitingCartAction = false;
      const reply = isEnglishMessage(text, session)
        ? 'What tire size or position would you like to add?'
        : '¿Qué medida o posición quieres agregar?';
      session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
      if (session.history.length > 6) session.history = session.history.slice(-6);
      return reply;
    }
    if (cartIntent.action !== 'add_item') {
      const reply = cartActionQuestion(text, session);
      session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
      if (session.history.length > 6) session.history = session.history.slice(-6);
      return reply;
    }
    session.awaitingCartAction = false;
  }

  if (session.awaitingCartConfirmation) {
    if (cartIntent.action === 'remove_item') {
      const removed = removeCartLine(session, cartIntent);
      const reply = removed
        ? `${cartSummary(session, text)}\n\n${cartReviewQuestion(text, session)}`
        : `${cartSummary(session, text)}\n\n${isEnglishMessage(text, session) ? 'Tell me which line number or brand you want to remove.' : 'Dime qué número de línea o marca quieres quitar.'}`;
      if (removed && session.modalidad && session.cartLines.length > 0) {
        session.awaitingCartConfirmation = false;
        session.awaitingFulfillment = true;
        session.modalidad = null;
        return sendCheckoutReply(`${cartSummary(session, text)}\n\n${fulfillmentQuestion(text, session)}`);
      }
      session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
      if (session.history.length > 6) session.history = session.history.slice(-6);
      return reply;
    }
    if (cartIntent.action === 'confirm_cart') {
      if (!(session.cartLines || []).some(line => line.tire && line.qty)) {
        session.awaitingCartConfirmation = false;
        const reply = isEnglishMessage(text, session)
          ? 'Your cart is empty. What tire size or position would you like to add?'
          : 'Tu carrito está vacío. ¿Qué medida o posición quieres agregar?';
        session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
        if (session.history.length > 6) session.history = session.history.slice(-6);
        return reply;
      }
      session.awaitingCartConfirmation = false;
      if (!session.modalidad) {
        session.awaitingFulfillment = true;
        return sendCheckoutReply(fulfillmentQuestion(text, session));
      }
      return sendCheckoutReply(confirmedCartQuote(text, session));
    }
    if (cartIntent.action === 'add_item') {
      session.modalidad = null;
      session.confirmedModalidad = null;
    }
    if (cartIntent.action === 'add_item' && !cartIntent.hasItemDetails) {
      session.awaitingCartConfirmation = false;
      const reply = isEnglishMessage(text, session)
        ? 'What tire size or position would you like to add?'
        : '¿Qué medida o posición quieres agregar?';
      session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
      if (session.history.length > 6) session.history = session.history.slice(-6);
      return reply;
    }
    if (cartIntent.action === 'show_cart' || cartIntent.action === 'unclear' || cartIntent.action === 'finish_adding') {
      const reply = session.modalidad
        ? finalCartReviewReply(text, session)
        : `${cartSummary(session, text)}\n\n${cartReviewQuestion(text, session)}`;
      session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
      if (session.history.length > 6) session.history = session.history.slice(-6);
      return reply;
    }
    session.awaitingCartConfirmation = false;
  }

  if (asksToRepeatInventoryOptions(text)) {
    const reply = buildExactInventoryReplyFromSearches(session, text);
    if (reply) {
      session.history.push({ role: 'user', content: text });
      session.history.push({ role: 'assistant', content: reply });
      if (session.history.length > 6) session.history = session.history.slice(-6);
      console.log(`[REPEAT INVENTORY EXACT ${BOT_VERSION}] phone=${session.phone || userId}`);
      return reply;
    }
  }

  const confirmsOrder = /^(?:s[ií]|yes|confirmo|confirmamos|correcto|de acuerdo|ok|okay|dale)[.! ]*$/i.test(text);
  if (session.awaitingOrderConfirmation && confirmsOrder) {
    session.awaitingOrderConfirmation = false;
    session.awaitingInvoiceData = true;
    session.invoiceData = {};
    session.invoiceField = 'name';
    const reply = isEnglishMessage(text, session)
      ? 'What is the full name for the invoice?'
      : '¿Cuál es el nombre completo para la factura?';
    session.history.push({ role: 'user', content: text });
    session.history.push({ role: 'assistant', content: reply });
    if (session.history.length > 6) session.history = session.history.slice(-6);
    return reply;
  }

  // Name comes from WhatsApp contact — no need to ask

  // ── Capture phone (non-WA) ───────────────────────────────────────────────
  if (!isWA && !session.phone && session.step === 'phone') {
    const extracted = extractPhone(text);
    if (extracted) {
      session.phone = extracted;
      session.step  = 'searching';
    }
  }

  // ── Capture email if offered ─────────────────────────────────────────────
  if (session.emailOffered && !session.email) {
    const extracted = extractEmail(text);
    if (extracted) {
      session.email = extracted;
      updateLeadEmail(session.phone || userId, session.email);
      console.log(`[EMAIL] ${session.name} | ${session.email}`);
    }
  }

  // ── Capture invoice data one field at a time ──────────────────────────────
  if (session.awaitingInvoiceData) {
    const english = isEnglishMessage(text, session);
    session.invoiceData = session.invoiceData || {};

    if (session.invoiceField === 'name') {
      session.invoiceData.name = text;
      session.name = text;
      session.invoiceField = 'company';
      const reply = english ? 'What is the company name? Reply "none" if it does not apply.' : '¿Cuál es el nombre de la empresa? Responde "no" si no aplica.';
      session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
      if (session.history.length > 6) session.history = session.history.slice(-6);
      return reply;
    }

    if (session.invoiceField === 'company') {
      session.invoiceData.company = /^(?:no|ninguna|no aplica|n\/?a|none|not applicable)$/i.test(text) ? '' : text;
      session.invoiceField = 'address';
      const reply = english ? 'What is the full billing address?' : '¿Cuál es la dirección completa para la factura?';
      session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
      if (session.history.length > 6) session.history = session.history.slice(-6);
      return reply;
    }

    if (session.invoiceField === 'address') {
      session.invoiceData.address = text;
      session.invoiceField = 'email';
      const reply = english ? 'What is the email address?' : '¿Cuál es el correo electrónico?';
      session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
      if (session.history.length > 6) session.history = session.history.slice(-6);
      return reply;
    }

    const emailInText = extractEmail(text);
    if (!emailInText) {
      const reply = english ? 'Please send a valid email address.' : 'Envíame un correo electrónico válido.';
      session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
      if (session.history.length > 6) session.history = session.history.slice(-6);
      return reply;
    }
    session.invoiceData.email = emailInText;
    session.email = emailInText;
    session.orderEmail = emailInText;

    const orderLines  = session.confirmedOrderLines || 'ver cotización';
    const orderModal  = session.confirmedModalidad  || session.modalidad || 'pendiente';
    const orderTotal  = session.lastQuoteTotal
      ? '$' + parseFloat(session.lastQuoteTotal).toLocaleString('en-US', {minimumFractionDigits:2, maximumFractionDigits:2})
      : '';

    session.pendingOrder = {
      name:      session.invoiceData.name,
      company:   session.invoiceData.company,
      address:   session.invoiceData.address,
      phone:     session.phone || userId,
      email:     emailInText,
      order:     orderLines,
      total:     orderTotal,
      modalidad: orderModal,
    };
    session.awaitingInvoiceData = false;
    session.invoiceField = null;
    if (!SHEETS_ORDER_LOGGING_ENABLED) {
      session.orderCompleted = true;
      session.conversationEnded = true;
      const reply = english
        ? 'Thanks. Your order details are here in WhatsApp for our team to review.'
        : 'Gracias. Los datos de tu pedido quedaron en este chat para que nuestro equipo los revise.';
      session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
      if (session.history.length > 6) session.history = session.history.slice(-6);
      console.log('[ORDER MANUAL REVIEW]');
      return reply;
    }

    console.log(`[ORDER CONFIRMED] name=${session.invoiceData.name} order=${orderLines} total=${orderTotal} modalidad=${orderModal}`);
    session.awaitingPromoAnswer = true;
    const reply = english
      ? 'Would you like to join our email list to receive information about promotions?'
      : '¿Quieres inscribirte en nuestra lista de correos para recibir información sobre promociones?';
    session.history.push({ role: 'user', content: text });
    session.history.push({ role: 'assistant', content: reply });
    if (session.history.length > 6) session.history = session.history.slice(-6);
    return reply;
  }

  // ── Detect promo subscription consent ────────────────────────────────────
  const acceptedPromo = /\bsi\b|\byes\b|claro|dale|por supuesto|me apunto|suscrib|quiero|\bok\b|bueno/i.test(text);
  const declinedPromo = /\bno\b|no gracias|paso/i.test(text);
  if (session.awaitingPromoAnswer && session.pendingOrder && !session.promoAnswered) {
    if (acceptedPromo || declinedPromo) {
      const promoVal = acceptedPromo ? 'si' : 'no';
      const saved = await logOrderToSheet({
        ...session.pendingOrder,
        promo: promoVal,
      });
      if (!saved) {
        const reply = isEnglishMessage(text, session)
          ? 'I could not save the order information. Please try again shortly.'
          : 'No pude guardar los datos del pedido. Por favor, inténtalo nuevamente en unos minutos.';
        session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
        if (session.history.length > 6) session.history = session.history.slice(-6);
        return reply;
      }
      session.awaitingPromoAnswer = false;
      session.promoAnswered = true;
      session.logged = true;
      session.orderCompleted = true;
      console.log(`[SHEET WRITE] ${session.pendingOrder.name} | promo=${promoVal}`);
      const reply = completedOrderReply(session.pendingOrder.modalidad, text, session);
      session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
      if (session.history.length > 6) session.history = session.history.slice(-6);
      return reply;
    }
    const reply = isEnglishMessage(text, session)
      ? 'Please answer yes or no. Would you like to join our email list for promotions?'
      : 'Responde sí o no. ¿Quieres inscribirte en nuestra lista de correos para recibir promociones?';
    session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
    if (session.history.length > 6) session.history = session.history.slice(-6);
    return reply;
  }

  // ── Detect tire search params ─────────────────────────────────────────────
  const sizeDetails = findTireSize(text);
  const newSize = sizeDetails?.size;
  let quantityText = text;
  if (sizeDetails) {
    const { index, 0: matchedSize } = sizeDetails.match;
    quantityText = text.slice(0, index) + ' ' + text.slice(index + matchedSize.length);
  }
  const sizeMatch = newSize ? [newSize] : null;
  let explicitPos = normalizePosition(text);
  if (!explicitPos && session.awaitingRadialPosition) {
    explicitPos = await classifyPositionReply(text, session.language || 'es');
  }
  const radialQtyMatch = text.match(/\b([1-9][0-9]?)\s+(?:llantas?\s+|gomas?\s+|tires?\s+)?radiales?\b/i);

  if (radialQtyMatch && !explicitPos) {
    session.pendingRadialQty = validRequestedQty(radialQtyMatch[1]);
    const needsSize = !session.current.size;
    session.awaitingRadialSize = needsSize;
    session.awaitingRadialPosition = !needsSize;
    const reply = needsSize
      ? (isEnglishMessage(text, session) ? 'What tire size do you need?' : '¿Qué medida de llanta necesitas?')
      : (isEnglishMessage(text, session)
          ? 'For which position: steer, traction, trailer, or all position?'
          : '¿Para qué posición: direccional, tracción, trailer o all position?');
    session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
    if (session.history.length > 6) session.history = session.history.slice(-6);
    return reply;
  }

  if (session.awaitingRadialSize && newSize && !explicitPos) {
    session.current.size = newSize;
    session.awaitingRadialSize = false;
    session.awaitingRadialPosition = true;
    const reply = isEnglishMessage(text, session)
      ? 'For which position: steer, traction, trailer, or all position?'
      : '¿Para qué posición: direccional, tracción, trailer o all position?';
    session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
    if (session.history.length > 6) session.history = session.history.slice(-6);
    return reply;
  }

  if (session.awaitingRadialPosition && !explicitPos) {
    const reply = isEnglishMessage(text, session)
      ? 'For which position: steer, traction, trailer, or all position?'
      : '¿Para qué posición: direccional, tracción, trailer o all position?';
    session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
    if (session.history.length > 6) session.history = session.history.slice(-6);
    return reply;
  }

  if (explicitPos && session.pendingRadialQty) {
    setRequestedQty(session, explicitPos, session.pendingRadialQty);
    session.pendingRadialQty = null;
    session.awaitingRadialSize = false;
    session.awaitingRadialPosition = false;
  }

  if (!newSize && isRimOnlySize(text)) {
    const reply = withInitialAssistantIntro(askPreciseSizeForRimReply(text, session), text, isFirstInteraction, session);
    session.awaitingSizeForPosition = true;
    session.history.push({ role: 'user', content: text });
    session.history.push({ role: 'assistant', content: reply });
    if (session.history.length > 6) session.history = session.history.slice(-6);
    return reply;
  }

  if (newSize) {
    session.awaitingOrderConfirmation = false;
    if (session.current.size && newSize !== session.current.size) {
      session.current.origin = null;
      session.requestedQtyByPosition = {};
      session.awaitingQuantity = false;
      session.pendingCartLineKey = null;
    }
    session.current.size = newSize;
    if (!explicitPos && !session.awaitingSizeForPosition) {
      session.current.position = null;
      session.current.pendingPositions = [];
    }
    session.awaitingSizeForPosition = false;
    session.current.step = 'searching';
  }

  // Detect requested quantities. Bare numbers are intentionally ignored here:
  // in this flow they are option indexes unless paired with tire units/position.
  const qtyPosMatches = extractPositionQuantities(quantityText);
  const namedQtyMatch = text.match(/^\s*(?:(?:quiero|necesito|dame|llevo|me llevo|voy a llevar)\s+)?([1-9][0-9]?)\s+(.+?)\s*$/i);
  const tiresForNamedQty = session.current.tires?.length
    ? session.current.tires
    : (getLastSearch(session)?.tires || []);
  const namedQtyTire = namedQtyMatch
    ? tiresForNamedQty.find(tire => {
        const requestedName = normalizeProductText(namedQtyMatch[2]);
        return (tire.brand && requestedName.includes(normalizeProductText(tire.brand)))
          || (tire.name && normalizeProductText(tire.name).includes(requestedName));
      })
    : null;
  const quantityWithNamedSelection = namedQtyTire ? validRequestedQty(namedQtyMatch[1]) : null;
  const generalQty = extractGeneralQuantity(quantityText) || quantityWithNamedSelection;
  let inputConsumedAsQuantity = false;
  let selectedByQuantityReply = null;
  if (qtyPosMatches.length > 0) {
    qtyPosMatches.forEach(({ posKey, qty }) => setRequestedQty(session, posKey, qty));
    session.awaitingQuantity = false;
    inputConsumedAsQuantity = true;
    console.log('[QTY BY POSITION]', JSON.stringify(session.requestedQtyByPosition));
  } else if (generalQty) {
    const qtyPositionKey = quantityWithNamedSelection
      ? getSelectionPositionKey(session)
      : (explicitPos || session.current.position || DEFAULT_POSITION_KEY);
    setRequestedQty(session, qtyPositionKey, generalQty, quantityWithNamedSelection ? session.lastShownSearchKey : null);
    session.awaitingQuantity = false;
    inputConsumedAsQuantity = true;
    console.log('[QTY DEFAULT]', JSON.stringify(session.requestedQtyByPosition));
  } else if (session.awaitingQuantity && !newSize && !explicitPos) {
    const bareQty = extractBareQuantity(text);
    if (bareQty) {
      setRequestedQty(session, getSelectionPositionKey(session), bareQty, session.lastShownSearchKey);
      const pendingLine = session.cartLines?.find(line => line.key === session.pendingCartLineKey);
      if (pendingLine) pendingLine.qty = bareQty;
      else if (session.current.tires.length === 1) {
        selectedByQuantityReply = { tire: session.current.tires[0], idx: 0, kind: 'quantity' };
      }
      session.pendingCartLineKey = null;
      session.awaitingQuantity = false;
      inputConsumedAsQuantity = true;
      console.log('[QTY BARE]', JSON.stringify(session.requestedQtyByPosition));
    }
  }

  const pos = explicitPos;
  if (pos) {
    if (!isPositionDeclineMessage) delete session.declinedPositions[pos];
    session.current.position = pos;
    const allPositions = [];
    for (const [key, kws] of Object.entries(POSITION_KEYWORDS)) {
      if (kws.some(k => text.toLowerCase().includes(k))) allPositions.push(key);
    }
    if (allPositions.length > 1) {
      session.current.position = allPositions[0];
      session.current.pendingPositions = allPositions.slice(1);
    }
  }
  const brandHit = requestedTireBrand(text);
  if (brandHit && !isPositionDeclineMessage) session.current.brand = brandHit;
  if (pos && !newSize && !session.current.size) {
    const reply = withInitialAssistantIntro(askSizeForPositionReply(pos, text, session), text, isFirstInteraction, session);
    session.awaitingSizeForPosition = true;
    session.history.push({ role: 'user', content: text });
    session.history.push({ role: 'assistant', content: reply });
    if (session.history.length > 6) session.history = session.history.slice(-6);
    return reply;
  }

  const cheapest = /económic|econom|cheapest|más barat|barata|menor precio|precio.?más.?bajo/i.test(text);

  // Detect origin filter
  const ORIGIN_MAP = [
    { keywords: /american[ao]s?|\bUSA\b|estados unidos/i,  value: 'USA' },
    { keywords: /indian[ao]s?|\bINDIA\b/i,                 value: 'INDIA' },
    { keywords: /vietnamit[ao]s?|vietnam/i,                  value: 'VIETNAM' },
    { keywords: /camboyanas?|cambodia|camboya/i,              value: 'CAMBOIA' },
    { keywords: /brasileñ[ao]s?|brasil|brazil/i,             value: 'BRASIL' },
    { keywords: /japonesas?|japan|japon/i,                   value: 'JAPONESA' },
    { keywords: /chinas?|china/i,                            value: 'CHINA' },
    { keywords: /coreanas?|korea|corea/i,                    value: 'KOREA' },
  ];
  const originMatch = ORIGIN_MAP.find(o => o.keywords.test(text));
  if (originMatch) session.current.origin = originMatch.value;

  // ── Build context tags ────────────────────────────────────────────────────
  let contactContext = '';
  contactContext += `\n[SESSION LANGUAGE: ${session.language || 'es'}]`;
  if (session.name)  contactContext += `\n[CUSTOMER NAME: ${session.name}]`;
  if (session.phone) contactContext += `\n[CUSTOMER PHONE: ${session.phone}]`;
  if (session.email) contactContext += `\n[CUSTOMER EMAIL: ${session.email}]`;

  let needsPhone = '';
  if (!isWA && session.name && !session.phone && session.step === 'phone') {
    needsPhone = '\n[NEEDS_PHONE]';
  }

  // ── Fetch inventory ───────────────────────────────────────────────────────
  let inventoryContext = '';
  let deterministicReply = '';
  const inventoryReplyParts = [];
  let shownOptionCount = 0;
  const brandNeedsSearch = brandHit && !tiresForNamedQty.some(tire => tireHasBrand(tire, brandHit));
  if (brandNeedsSearch && !pos && !newSize) {
    session.current.position = session.searches.find(search => search.key === session.lastShownSearchKey)?.position
      || session.current.position;
  }
  const hasNewSearchTrigger = sizeMatch || pos || brandNeedsSearch || /all.?position|todas.?posicion/i.test(text) ||
    Object.keys(session.requestedQtyByPosition||{}).some(k =>
      POSITION_KEYWORDS[k]?.some(kw => text.toLowerCase().includes(kw))
    );

  if (session.current.size && session.current.size.length > 3 && hasNewSearchTrigger && !isPositionDeclineMessage) {
    session.current.searchKeys = [];
    session.lastShownSearchKey = null;
    session.awaitingQuantity = false;
    session.current.shownPositions = [];
    try {
      await fetchAllInventory();
      const brandForSearch = session.current.brand;
      console.log(`[FILTER] size=${session.current.size} pos=${session.current.position} origin=${session.current.origin} brand=${brandForSearch}`);
      const tires = filterTires(session.current.size, session.current.position, brandForSearch, session.current.origin);
      session.current.tires = tires;

      if (tires.length > 0) {
        const cheapLabel = cheapest ? ' — CLIENTE QUIERE LA MÁS ECONÓMICA, destaca la #1' : '';
        const isTruck    = getRimSize(session.current.size) >= 22.5;
        const posLabel   = isTruck
          ? (session.current.position
              ? ` | Posición: ${session.current.position}`
              : ' | (sin filtro posición — ES CAMIÓN, pregunta posición)')
          : ' | AUTOMÓVIL';
        const mountNote = isTruck
          ? '| Monte disponible'
          : '| NO PRESTAMOS SERVICIO DE MONTE PARA ESTA MEDIDA — no decir que es gratis, decir que no ofrecemos instalación';
        const list = tires.map((t,i) => formatInventoryOption(t, i, isTruck)).join('\n');
        console.log(`[INVENTORY DIRECT ${BOT_VERSION}] ${tires.map(t => `${t.name}=$${t.price}/${t.stock}`).join(' | ')}`);
        const brandLabel  = session.current.brand  ? ` | Marca: ${session.current.brand}` : '';
        const originLabel = session.current.origin ? ` | Origen: ${session.current.origin}` : ' | Sin filtro de origen (mostrar todas las marcas disponibles)';
        inventoryContext = `\n\n[INVENTORY DATA: ${tires.length} llanta(s) para ${session.current.size}${posLabel}${brandLabel}${originLabel} ${mountNote}${cheapLabel}:\n${list}]`;
        inventoryReplyParts.push(list);
        shownOptionCount += tires.length;
        const qtyKey = session.current.position || DEFAULT_POSITION_KEY;
        if (!session.requestedQtyByPosition[qtyKey] && !session.requestedQtyByPosition[DEFAULT_POSITION_KEY]) {
          session.awaitingQuantity = true;
        }

        if (session.current.position) {
          session.current.shownPositions.push(session.current.position);
          session.lastShownPositions = [...session.current.shownPositions]; // persist
        }

        // Save current (first) position search before moving to pending
        saveCurrentSearch(session);

        // Process pending positions in same cycle
        while (session.current.pendingPositions && session.current.pendingPositions.length > 0) {
          const nextPos = session.current.pendingPositions.shift();
          session.current.position = nextPos;
          session.current.origin   = null;
          session.current.brand    = null;

          const nextTires = filterTires(session.current.size, nextPos, null, null);
          if (nextTires.length > 0) {
            const isTruckNext = getRimSize(session.current.size) >= 22.5;
            const nextList = nextTires.map((t,i) => formatInventoryOption(t, i, isTruckNext)).join('\n');
            inventoryContext += `\n\n[INVENTORY DATA POSICIÓN ${nextPos.toUpperCase()}: ${nextTires.length} llanta(s):\n${nextList}]`;
            inventoryReplyParts.push(nextList);
            shownOptionCount += nextTires.length;
            session.current.tires = nextTires;
          }
          if (session.current.position) {
          session.current.shownPositions.push(session.current.position);
          session.lastShownPositions = [...session.current.shownPositions]; // persist
        }
          // Save each pending position separately
          if (nextTires.length > 0) saveCurrentSearch(session);
        }

        if (!session.current.pendingPositions || session.current.pendingPositions.length === 0) {
          session.current.position = null;
          session.current.origin   = null;
          session.current.brand    = null;
        }

        // Lead logged only when order is confirmed with full customer data
        if (shownOptionCount > 1) session.awaitingQuantity = false;
        deterministicReply = `${inventoryReplyParts.join('\n\n')}\n\n${inventoryFollowupQuestion(shownOptionCount, text, session)}`;

      } else if (brandForSearch) {
        // No results with brand — retry without brand to show alternatives
        const isTruckRetry = getRimSize(session.current.size) >= 22.5;
        const tiresNoBrand = filterTires(session.current.size, session.current.position, null, session.current.origin);
        if (tiresNoBrand.length > 0) {
          session.current.tires = tiresNoBrand;
          const list = tiresNoBrand.map((t,i) => formatInventoryOption(t, i, isTruckRetry)).join('\n');
          const altNote = `No hay ${brandForSearch} disponible en esa medida/posición.`;
          inventoryContext = `\n\n[INVENTORY DATA: ${altNote} Opciones en ${session.current.size}${session.current.position?' pos:'+session.current.position:''} (${tiresNoBrand.length}):\n${list}]`;
          inventoryReplyParts.push(`${english
            ? `${brandForSearch} is unavailable in this size and position. Available alternatives:`
            : `No hay ${brandForSearch} en esta medida y posición. Alternativas disponibles:`}\n${list}`);
          shownOptionCount += tiresNoBrand.length;
          saveCurrentSearch(session, true);
        } else {
          session.current.tires = [];
          session.awaitingQuantity = false;
          inventoryContext = `\n\n[INVENTORY DATA: Sin resultados para ${session.current.size}${session.current.position?' pos:'+session.current.position:''}. No hay stock de esa medida/posición.]`;
          deterministicReply = noStockReply(session.current.size, text, session);
        }

        // Always mark this position as shown and process remaining pending positions
        if (session.current.position) session.current.shownPositions.push(session.current.position);

        while (session.current.pendingPositions && session.current.pendingPositions.length > 0) {
          const nextPos = session.current.pendingPositions.shift();
          session.current.position = nextPos;
          session.current.origin   = null;
          session.current.brand    = null;

          const nextTires = filterTires(session.current.size, nextPos, null, null);
          if (nextTires.length > 0) {
            const isTruckNext = getRimSize(session.current.size) >= 22.5;
            const nextList = nextTires.map((t,i) => formatInventoryOption(t, i, isTruckNext)).join('\n');
            inventoryContext += `\n\n[INVENTORY DATA POSICIÓN ${nextPos.toUpperCase()}: ${nextTires.length} llanta(s):\n${nextList}]`;
            inventoryReplyParts.push(nextList);
            shownOptionCount += nextTires.length;
            session.current.tires = nextTires;
          }
          if (nextTires.length > 0) saveCurrentSearch(session);
          if (session.current.position) session.current.shownPositions.push(session.current.position);
        }

        // Clear brand/origin after processing all positions
        session.current.position = null;
        session.current.origin   = null;
        session.current.brand    = null;
        if (inventoryReplyParts.length > 0) {
          if (shownOptionCount > 1) session.awaitingQuantity = false;
          deterministicReply = `${inventoryReplyParts.join('\n\n')}\n\n${inventoryFollowupQuestion(shownOptionCount, text, session)}`;
        }

      } else {
        session.current.tires = [];
        session.awaitingQuantity = false;
        inventoryContext = `\n\n[INVENTORY DATA: Sin resultados para ${session.current.size}${session.current.position?' pos:'+session.current.position:''}. No hay stock de esa medida/posición.]`;
        deterministicReply = noStockReply(session.current.size, text, session);
      }
    } catch (err) {
      console.error('Inventory fetch error:', err.message);
      inventoryContext = `\n\n[INVENTORY DATA: Error al obtener inventario. Invita a continuar por este mismo chat.]`;
    }
  }

  if (deterministicReply) {
    deterministicReply = withInitialAssistantIntro(deterministicReply, text, isFirstInteraction, session);
    session.history.push({ role: 'user', content: text });
    session.history.push({ role: 'assistant', content: deterministicReply });
    if (session.history.length > 6) session.history = session.history.slice(-6);
    console.log(`[DETERMINISTIC REPLY ${BOT_VERSION}] size=${session.current.size} text="${text.substring(0,80)}"`);
    return deterministicReply;
  }

  // ── Tire selection — runs unconditionally before quote generation ──────────
  const selectionSearch = session.searches.find(search => search.key === session.lastShownSearchKey);
  const selectedOption = selectedByQuantityReply
    || (inputConsumedAsQuantity && !quantityWithNamedSelection
      ? null
      : findSelection(text, selectionSearch?.tires));
  if (selectedOption && selectionSearch) {
    const posKey = selectionSearch.position || DEFAULT_POSITION_KEY;
    const explicitQty = session.requestedQtyBySearch[selectionSearch.key]
      || session.requestedQtyByPosition[posKey]
      || session.requestedQtyByPosition[DEFAULT_POSITION_KEY]
      || null;
    session.awaitingOrderConfirmation = false;
    session.selectedTires[posKey] = selectedOption.tire;
    session.selectedTiresBySearch[selectionSearch.key] = selectedOption.tire;
    const lineKey = `${selectionSearch.key}|${selectedOption.tire.id || selectedOption.tire.name}`;
    const existingLine = session.cartLines.find(line => line.key === lineKey);
    if (existingLine) {
      if (explicitQty) existingLine.qty = explicitQty;
    } else {
      session.cartLines.push({
        key: lineKey,
        searchKey: selectionSearch.key,
        size: selectionSearch.size,
        position: selectionSearch.position,
        tire: selectedOption.tire,
        qty: explicitQty,
      });
    }
    session.pendingCartLineKey = explicitQty ? null : lineKey;
    console.log(`[SELECTION] posKey=${posKey} tire=${selectedOption.tire.brand} idx=${selectedOption.idx} kind=${selectedOption.kind}`);

    let pendingSearch = getNextUnselectedSearch(session);
    while (pendingSearch?.tires?.length === 1 && !pendingSearch.alternatives) {
      const pendingPosKey = pendingSearch.position || DEFAULT_POSITION_KEY;
      session.selectedTires[pendingPosKey] = pendingSearch.tires[0];
      session.selectedTiresBySearch[pendingSearch.key] = pendingSearch.tires[0];
      const autoQty = session.requestedQtyBySearch[pendingSearch.key]
        || session.requestedQtyByPosition[pendingPosKey]
        || session.requestedQtyByPosition[DEFAULT_POSITION_KEY]
        || null;
      const autoLineKey = `${pendingSearch.key}|${pendingSearch.tires[0].id || pendingSearch.tires[0].name}`;
      if (!session.cartLines.some(line => line.key === autoLineKey)) {
        session.cartLines.push({
          key: autoLineKey,
          searchKey: pendingSearch.key,
          size: pendingSearch.size,
          position: pendingSearch.position,
          tire: pendingSearch.tires[0],
          qty: autoQty,
        });
      }
      if (!autoQty) session.pendingCartLineKey = autoLineKey;
      console.log(`[AUTO SELECTION] posKey=${pendingPosKey} tire=${pendingSearch.tires[0].brand}`);
      pendingSearch = getNextUnselectedSearch(session);
    }
    if (pendingSearch) {
      session.current.tires = pendingSearch.tires;
      session.current.position = pendingSearch.position;
      session.current.shownPositions = [pendingSearch.position || DEFAULT_POSITION_KEY];
      session.lastShownPositions = [...session.current.shownPositions];
      session.lastShownSearchKey = pendingSearch.key;
      const reply = pendingPositionSelectionReply(pendingSearch, text, session);
      session.history.push({ role: 'user', content: text });
      session.history.push({ role: 'assistant', content: reply });
      if (session.history.length > 6) session.history = session.history.slice(-6);
      return reply;
    }
  }

  const asksCashOrCardPrice = /\b(?:cash|efectivo|contado|tarjeta|credit card)\b/i.test(text)
    && /\b(?:precio|costo|descuento|cambia|mismo|recargo|price|discount|different|change|fee)\b/i.test(text);
  if (asksCashOrCardPrice) {
    const hasSelectedTire = Object.values(session.selectedTires || {}).some(Boolean);
    const baseReply = isEnglishMessage(text, session)
      ? 'The tire price is the same when paying cash or by card. Credit-card payments have a 3% surcharge; cash has no additional discount.'
      : 'El precio de la llanta es el mismo pagando en efectivo o con tarjeta. Los pagos con tarjeta de crédito tienen un recargo del 3%; en efectivo no hay descuento adicional.';
    const selectionQuestion = isEnglishMessage(text, session)
      ? 'Which tire option do you prefer?'
      : '¿Cuál opción de llanta prefieres?';
    const reply = hasSelectedTire ? baseReply : `${baseReply}\n\n${selectionQuestion}`;
    session.history.push({ role: 'user', content: text });
    session.history.push({ role: 'assistant', content: reply });
    if (session.history.length > 6) session.history = session.history.slice(-6);
    return reply;
  }

  if (!selectedOption) {
    let pendingSearch = getNextUnselectedSearch(session);
    if (pendingSearch) {
      const pendingAction = await classifyPendingPositionReply(
        text,
        pendingSearch.position,
        session.language || 'es'
      );
      if (pendingAction === 'decline') {
        const declinedPosition = pendingSearch.position || DEFAULT_POSITION_KEY;
        session.declinedPositions[declinedPosition] = true;
        delete session.selectedTires[declinedPosition];
        delete session.selectedTiresBySearch[pendingSearch.key];
        session.cartLines = session.cartLines.filter(line => line.position !== pendingSearch.position);
        console.log(`[AI POSITION DECLINED] ${declinedPosition}`);
        pendingSearch = getNextUnselectedSearch(session);
        if (!pendingSearch && session.cartLines.some(line => line.tire && line.qty)) {
          session.awaitingCartAction = true;
          const reply = cartActionQuestion(text, session);
          session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
          if (session.history.length > 6) session.history = session.history.slice(-6);
          return reply;
        }
      }
    }
    if (pendingSearch) {
      session.current.tires = pendingSearch.tires;
      session.current.position = pendingSearch.position;
      session.current.shownPositions = [pendingSearch.position || DEFAULT_POSITION_KEY];
      session.lastShownPositions = [...session.current.shownPositions];
      session.lastShownSearchKey = pendingSearch.key;
      const reply = pendingPositionSelectionReply(pendingSearch, text, session);
      session.history.push({ role: 'user', content: text });
      session.history.push({ role: 'assistant', content: reply });
      if (session.history.length > 6) session.history = session.history.slice(-6);
      return reply;
    }
  }
  if (selectedOption || inputConsumedAsQuantity) {
    const missingQtyLine = session.cartLines.find(line => !line.qty);
    if (missingQtyLine) {
      const missingSearch = session.searches.find(search => search.key === missingQtyLine.searchKey);
      session.pendingCartLineKey = missingQtyLine.key;
      session.awaitingQuantity = true;
      if (missingSearch) {
        session.lastShownSearchKey = missingSearch.key;
        session.current.position = missingSearch.position;
        session.current.shownPositions = [missingSearch.position || DEFAULT_POSITION_KEY];
        session.lastShownPositions = [...session.current.shownPositions];
      }
      const positionLabel = missingQtyLine.position ? ` ${missingQtyLine.position}` : '';
      const reply = isEnglishMessage(text, session)
        ? `How many ${missingQtyLine.tire.brand} ${missingQtyLine.size}${positionLabel} tires do you need?`
        : `¿Cuántas llantas ${missingQtyLine.tire.brand} ${missingQtyLine.size}${positionLabel} necesitas?`;
      session.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
      if (session.history.length > 6) session.history = session.history.slice(-6);
      return reply;
    }
  }
  if (isPositionDeclineMessage
      && Object.values(session.selectedTires || {}).some(Boolean)
      && !session.modalidad
      && !session.confirmedModalidad) {
    session.awaitingCartAction = true;
    const reply = cartActionQuestion(text, session);
    session.history.push({ role: 'user', content: text });
    session.history.push({ role: 'assistant', content: reply });
    if (session.history.length > 6) session.history = session.history.slice(-6);
    return reply;
  }

  if (selectedOption) {
    const posKey = getSelectionPositionKey(session);
    const selectedSearchKey = session.lastShownSearchKey;
    const hasRequestedQty = !!(
      session.requestedQtyBySearch?.[selectedSearchKey]
      || session.requestedQtyByPosition?.[posKey]
      || session.requestedQtyByPosition?.[DEFAULT_POSITION_KEY]
    );
    if (!hasRequestedQty) {
      session.awaitingQuantity = true;
      const reply = inventoryQuantityQuestion(text, session);
      session.history.push({ role: 'user', content: text });
      session.history.push({ role: 'assistant', content: reply });
      if (session.history.length > 6) session.history = session.history.slice(-6);
      return reply;
    }
    if (!session.modalidad && !session.confirmedModalidad) {
      session.awaitingCartAction = true;
      const reply = cartActionQuestion(text, session);
      session.history.push({ role: 'user', content: text });
      session.history.push({ role: 'assistant', content: reply });
      if (session.history.length > 6) session.history = session.history.slice(-6);
      return reply;
    }
  }
  if (inputConsumedAsQuantity
      && Object.values(session.selectedTires || {}).some(Boolean)
      && !session.modalidad
      && !session.confirmedModalidad) {
    session.awaitingCartAction = true;
    const reply = cartActionQuestion(text, session);
    session.history.push({ role: 'user', content: text });
    session.history.push({ role: 'assistant', content: reply });
    if (session.history.length > 6) session.history = session.history.slice(-6);
    return reply;
  }

  const userMessage = text + contactContext + needsPhone + inventoryContext;

  session.history.push({ role:'user', content: userMessage });
  if (session.history.length > 6) session.history = session.history.slice(-6);

  // step management — no longer ask for name

  const response = await client.messages.create({
    model:      'claude-haiku-4-5-20251001',
    max_tokens: 600,
    system:     SYSTEM_PROMPT,
    messages:   session.history,
  });

  const reply = withInitialAssistantIntro(response.content[0].text, text, isFirstInteraction, session);
  session.history.push({ role:'assistant', content: reply });
  return reply;
}

// ── Leads CSV endpoint ────────────────────────────────────────────────────────
function getLeadsCSV() {
  try {
    ensureLogHeader();
    return fs.readFileSync(LOG_FILE, 'utf8');
  } catch (e) {
    return 'fecha,canal,telefono,nombre,email,consulta\n';
  }
}

module.exports = { handleMessage, socialReply, getLeadsCSV, BIZ, FINANCE_OPTIONS };
