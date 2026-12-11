'use strict';

function normalize(value) {
  return String(value)
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const QUERY_WORDS = new Set([
  'delta', 'truck', 'parts', 'hola', 'buenos', 'dias', 'buenas', 'tienen', 'tienes',
  'hay', 'busco', 'necesito', 'quiero', 'precio', 'para', 'del', 'por', 'favor',
  'disponible', 'cuanto', 'cuesta', 'hello', 'looking', 'need', 'price', 'stock',
  'available', 'have', 'you',
]);

function findDeltaParts(snapshot, query) {
  const normalized = normalize(query);
  const padded = ` ${normalized} `;
  const exact = snapshot.items.filter(item => {
    const sku = normalize(item.sku);
    const compactSku = sku.replace(/ /g, '');
    return sku.length >= 3 && /\d/.test(sku)
      && (padded.includes(` ${sku} `) || padded.includes(` ${compactSku} `));
  });
  if (exact.length) {
    const items = exact.filter(item => !exact.some(other => {
      const sku = normalize(other.sku);
      const candidate = normalize(item.sku);
      return sku.length > candidate.length && ` ${sku} `.includes(` ${candidate} `);
    }));
    return { kind: 'sku', items };
  }

  const terms = normalized.split(' ').filter(term => term.length >= 3 && !QUERY_WORDS.has(term));
  if (!terms.length) return { kind: 'empty', items: [] };
  const matches = snapshot.items.filter(item => {
    const words = new Set(normalize(item.description).split(' '));
    return terms.every(term => words.has(term));
  });
  return { kind: 'description', items: matches.slice(0, 5), total: matches.length };
}

function findDeltaPartTypes(snapshot, searchTerms, details = [], accessoryTerms = []) {
  const tokens = value => normalize(value).split(' ')
    .filter(term => term && !QUERY_WORDS.has(term));
  const descriptions = snapshot.items.map(item => ({
    item,
    words: new Set(tokens(item.description)),
  }));
  const alternatives = searchTerms.map(tokens).filter(words => words.length);
  const accessoryWords = accessoryTerms.map(tokens).filter(words => words.length);
  const criteria = details.flatMap(tokens);
  const typed = descriptions.filter(({ words }) =>
    alternatives.some(terms => terms.every(term => words.has(term))));
  const matching = typed.filter(({ words }) => criteria.every(term => words.has(term)));
  const accessoryRank = ({ words }) => Number(accessoryWords.some(terms => terms.every(term => words.has(term))));
  const items = (matching.length ? matching : typed).sort((a, b) => accessoryRank(a) - accessoryRank(b));
  return {
    kind: 'description',
    items: items.slice(0, 5).map(({ item }) => item),
    total: items.length,
    detailsMatched: !criteria.length || matching.length > 0,
  };
}

function routeCatalog({ brand, tireSize, deltaMatch }) {
  if (brand === 'delta' && tireSize) return 'clarify';
  if (brand === 'tires' && deltaMatch.kind === 'sku') return 'clarify';
  if (brand === 'delta' || brand === 'tires') return brand;
  if (tireSize && deltaMatch.kind === 'sku') return 'clarify';
  if (tireSize) return 'tires';
  if (deltaMatch.kind === 'sku') return 'delta';
  return 'clarify';
}

function deltaReply(snapshot, match, { asOfToday, maxAgeDays, currency, english = false, useApprovedSnapshot = false }) {
  if (match.kind !== 'sku' || match.items.length !== 1) {
    const options = match.items.map(item => `${item.sku}: ${item.description}`).join('\n');
    if (english) {
      return options ? `${options}\n\nCan you confirm the exact part number?`
        : 'Can you share the part number or more details so I can look it up in Delta’s catalog?';
    }
    return options
      ? `${options}\n\n¿Me confirmas el número de parte exacto?`
      : '¿Me das el número de parte o más detalles del repuesto para buscarlo en Delta?';
  }
  return deltaItemReply(snapshot, match.items[0], { asOfToday, maxAgeDays, currency, english, useApprovedSnapshot });
}

function deltaItemReply(snapshot, item, { asOfToday, maxAgeDays, currency, english = false, useApprovedSnapshot = false }) {
  const label = `${item.sku}: ${item.description}`;
  const age = (Date.parse(asOfToday) - Date.parse(snapshot.asOf)) / 86_400_000;
  const validAge = Number.isInteger(age) && age >= 0;
  const withinAgeLimit = Number.isInteger(maxAgeDays) && maxAgeDays >= 0 && age <= maxAgeDays;
  if (!validAge || (!useApprovedSnapshot && !withinAgeLimit)) {
    return english ? `I found ${label}. I’ll need to verify current stock and pricing.`
      : `Encontré ${label}. Necesito verificar la disponibilidad y el precio actuales.`;
  }
  if (!Number.isInteger(item.stock) || item.stock < 0) {
    return english ? `I found ${label}. I’ll need to verify current stock.`
      : `Encontré ${label}. Necesito verificar la disponibilidad actual.`;
  }
  if (item.stock === 0) {
    return english ? `Delta’s inventory shows ${label} is out of stock.`
      : `El inventario de Delta muestra 0 unidades de ${label}.`;
  }
  if (!currency || typeof item.price !== 'number' || !Number.isFinite(item.price) || item.price <= 0) {
    return english ? `Delta’s inventory shows ${item.stock} available for ${label}. I’ll need to confirm the price.`
      : `El inventario de Delta muestra ${item.stock} disponibles de ${label}. Necesito confirmar el precio.`;
  }
  const price = new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(item.price);
  return english ? `Delta’s inventory shows ${item.stock} available for ${label} at ${price} each.`
    : `El inventario de Delta muestra ${item.stock} disponibles de ${label}, a ${price} por unidad.`;
}

module.exports = { findDeltaParts, findDeltaPartTypes, routeCatalog, deltaReply, deltaItemReply };
