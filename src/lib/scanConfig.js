// Settings for the store checks, read from config/store-scan.json (or
// SCAN_CONFIG_PATH) and, next to it, config/categories.txt (Walmart's category
// tree with the left-out categories marked "#"). Edited by hand, so everything
// is validated and problems are reported rather than crashing the server. See
// config/README.md.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WEEKDAYS, parseClock } from './scanSchedule.js';

export const DEFAULT_SCAN_CONFIG_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'config', 'store-scan.json');
const FILTER = /^[a-z_]+:.+$/; // e.g. "special_offers:Clearance"
/**
 * Walmart categories that are shop pages (brand shops, deals, gift guides,
 * "@ Manual Shelves") rather than product categories: categories.txt starts
 * them out left out, and the searches skip ones deeper than the file lists.
 * A left-out shop page is only not searched: Walmart files some items under
 * one (Dec 21: Sarah's Bakeshop melting wafers under Food's "Shop All
 * Candy", sold in stores), and those are kept.
 */
export const SHOP_PAGES = /^shop |shop by|featured|endeca|sweepstakes|ideas|lookbook|inspiration|manual|values|personalized|gifts? (ideas|guide|for)|(^| )gifts$|gift cards|deals|new arrivals|trending|savings|clearance|rollback/i;

/**
 * Read config/categories.txt: one category per line, "Name [id]", indented
 * under its parent (for reading only: Walmart's ids say where a category sits,
 * e.g. 4044_90548 is under 4044). A "#" before the name leaves the category
 * and everything under it out. Lines without an [id] are notes.
 * @returns {{ nodes: { id, name, commented, included }[], departments: string[], leftOut: string[], leftOutItems: string[], errors: string[] }}
 *   departments: the included top-level names, in file order; leftOut: the ids
 *   of left-out categories inside included departments (their own top-most
 *   ones), not searched; leftOutItems: those that aren't shop pages, whose
 *   items are left out too
 */
export function parseCategoryTree(text) {
  const nodes = [];
  const byId = new Map();
  const errors = [];
  String(text).split(/\r?\n/).forEach((line, i) => {
    const m = /^\s*(#\s*)?(\S.*?)\s*\[(\d+(?:_\d+)*)\]\s*$/.exec(line);
    if (!m) {
      if (line.trim() && !line.trim().startsWith('#')) errors.push(`categories.txt line ${i + 1}: expected "Name [id]" (or a "#" note): ${line.trim().slice(0, 60)}`);
      return;
    }
    const node = { id: m[3], name: m[2], commented: Boolean(m[1]) };
    if (byId.has(node.id)) errors.push(`categories.txt line ${i + 1}: [${node.id}] is listed twice`);
    byId.set(node.id, node);
    nodes.push(node);
  });
  const parentOf = (id) => byId.get(id.slice(0, id.lastIndexOf('_')));
  for (const node of nodes) {
    const parent = node.id.includes('_') ? parentOf(node.id) : null;
    node.parentIncluded = !parent || parent.included; // a parent missing from the file doesn't leave a category out
    node.included = !node.commented && node.parentIncluded;
  }
  const leftOut = nodes.filter((n) => n.id.includes('_') && n.commented && n.parentIncluded && byId.get(n.id.split('_')[0])?.included);
  return {
    nodes,
    departments: nodes.filter((n) => !n.id.includes('_') && n.included).map((n) => n.name),
    leftOut: leftOut.map((n) => n.id),
    leftOutItems: leftOut.filter((n) => !SHOP_PAGES.test(n.name)).map((n) => n.id),
    errors,
  };
}

/** Whether a Walmart category id path (e.g. an item's categoryNode "4044_90548_4047") is under a left-out category. */
export function inLeftOutCategory(categoryNode, leftOut) {
  if (!categoryNode || !leftOut?.size) return false;
  const parts = String(categoryNode).split('_');
  for (let n = 2; n <= parts.length; n++) if (leftOut.has(parts.slice(0, n).join('_'))) return true;
  return false;
}

const loaded = new Map(); // settings path -> { stamp, result }: read again only when a file changes

/**
 * The settings, read again whenever store-scan.json or categories.txt changes
 * (callers read the result, never change it).
 * @returns {{ config: object|null, errors: string[] }}
 */
export function loadScanConfig(path = DEFAULT_SCAN_CONFIG_PATH) {
  const mtime = (p) => { try { return statSync(p).mtimeMs; } catch { return null; } };
  const stamp = `${mtime(path)}|${mtime(join(dirname(path), 'categories.txt'))}`;
  const hit = loaded.get(path);
  if (hit?.stamp === stamp) return hit.result;
  const result = readScanConfig(path);
  loaded.set(path, { stamp, result });
  return result;
}

function readScanConfig(path) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    return { config: null, errors: [`Could not read ${path}: ${err.message}`] };
  }
  const errors = [];
  const strings = (value) => (Array.isArray(value) ? value.map((v) => String(v).trim()).filter(Boolean) : []);

  const stores = Array.isArray(raw.stores) ? raw.stores : [];
  if (!stores.length) errors.push('"stores" needs at least one store');
  for (const s of stores) {
    if (!/^\d+$/.test(String(s?.id ?? ''))) errors.push(`Store id ${JSON.stringify(s?.id)} should be a Walmart store number like "573"`);
  }
  const storeIds = new Set(stores.map((s) => String(s?.id)));
  const dailyStores = strings(raw.dailyStores);
  for (const id of dailyStores) if (!storeIds.has(id)) errors.push(`dailyStores: ${id} isn't in "stores"`);
  const rotatingStoresPerDay = raw.rotatingStoresPerDay == null ? 1 : Number(raw.rotatingStoresPerDay);
  if (!(Number.isInteger(rotatingStoresPerDay) && rotatingStoresPerDay >= 0)) errors.push('"rotatingStoresPerDay" should be a whole number, 0 or more');

  // The departments and left-out categories: config/categories.txt next to the
  // settings file, or (without one) a "departments" list in the settings.
  const categoriesPath = join(dirname(path), 'categories.txt');
  let departments = [...new Set(strings(raw.departments))];
  let leftOutCategories = [];
  let leftOutItemCategories = [];
  let listedCategories = [];
  if (existsSync(categoriesPath)) {
    const tree = parseCategoryTree(readFileSync(categoriesPath, 'utf8'));
    errors.push(...tree.errors);
    ({ departments, leftOut: leftOutCategories, leftOutItems: leftOutItemCategories } = tree);
    listedCategories = tree.nodes.map((n) => n.id);
    if (!departments.length) errors.push('categories.txt needs at least one department without "#"');
  } else if (!departments.length) errors.push('"departments" needs at least one department (or add config/categories.txt)');

  const schedule = {
    productListAt: raw.schedule?.productListAt ?? '04:00',
    storeChecksAt: raw.schedule?.storeChecksAt ?? '05:00',
    endAt: raw.schedule?.endAt ?? '20:00',
    tier3RebuildDay: raw.schedule?.tier3RebuildDay ?? 'Monday',
  };
  const hours = {};
  for (const [key, name, fallback] of [['productListAt', 'productListHour', 4], ['storeChecksAt', 'storeChecksHour', 5], ['endAt', 'endHour', 20]]) {
    const hour = parseClock(schedule[key], null);
    if (hour === null) errors.push(`"schedule.${key}" should be a time like "${String(fallback).padStart(2, '0')}:00"`);
    hours[name] = hour ?? fallback;
  }
  if (!WEEKDAYS.includes(schedule.tier3RebuildDay)) {
    errors.push('"schedule.tier3RebuildDay" should be a weekday like "Monday"');
    schedule.tier3RebuildDay = 'Monday';
  }

  const baseFilters = Array.isArray(raw.baseFilters) ? strings(raw.baseFilters) : ['retailer_type:Walmart', 'fulfillment_method:In-store'];
  const tierFilters = {
    1: strings(raw.tiers?.['1'] ?? ['special_offers:Clearance']),
    2: strings(raw.tiers?.['2'] ?? ['special_offers:Rollback', 'special_offers:Reduced Price']),
  };
  for (const f of [...baseFilters, ...tierFilters[1], ...tierFilters[2]]) {
    if (!FILTER.test(f)) errors.push(`Filter ${JSON.stringify(f)} should look like "special_offers:Clearance"`);
  }
  const newItemsDepartments = strings(raw.newItemsDepartments);
  for (const d of newItemsDepartments) if (!departments.includes(d)) errors.push(`newItemsDepartments: "${d}" isn't an included department in categories.txt`);
  const newItemsWeeks = raw.newItemsWeeks == null ? 8 : Number(raw.newItemsWeeks);
  if (!(Number.isInteger(newItemsWeeks) && newItemsWeeks >= 1 && newItemsWeeks <= 26)) errors.push('"newItemsWeeks" should be a whole number of weeks from 1 to 26, like 8');
  const walkDepartments = strings(raw.walkDepartments);
  for (const d of walkDepartments) if (!departments.includes(d)) errors.push(`walkDepartments: "${d}" isn't an included department in categories.txt`);
  const markdownPercent = raw.markdownPercent == null ? 10 : Number(raw.markdownPercent);
  if (!(markdownPercent > 0 && markdownPercent < 100)) errors.push('"markdownPercent" should be a number between 0 and 100, like 10');

  return {
    config: {
      zips: strings(raw.zips),
      stores: stores.map((s) => ({ id: String(s.id), label: s.label ?? null })),
      dailyStores,
      rotatingStoresPerDay: Number.isInteger(rotatingStoresPerDay) && rotatingStoresPerDay >= 0 ? rotatingStoresPerDay : 1,
      departments,
      // Walmart category ids left out inside those departments (categories.txt "#" lines:
      // not searched), those whose items are left out too (all but shop pages), and
      // every id the file lists (deeper categories follow their parent).
      leftOutCategories,
      leftOutItemCategories,
      listedCategories,
      // Search words per department (Walmart's search needs text); default: the department name.
      departmentQueries: raw.departmentQueries && typeof raw.departmentQueries === 'object' ? raw.departmentQueries : {},
      schedule: { ...schedule, ...hours },
      baseFilters,
      tierFilters,
      dealFeeds: raw.dealFeeds !== false,
      tier3Subcategories: raw.tier3Subcategories !== false,
      nightlyNewItems: raw.nightlyNewItems !== false,
      // The departments whose recent listings are read nightly (none listed: all of them).
      newItemsDepartments,
      // How many weeks of recent listings the nightly new listings re-read (Walmart prices new listings over weeks).
      newItemsWeeks: Number.isInteger(newItemsWeeks) && newItemsWeeks >= 1 && newItemsWeeks <= 26 ? newItemsWeeks : 8,
      // The departments whose whole feed is read once, in this order (none listed: off).
      walkDepartments,
      markdownGap: markdownPercent > 0 && markdownPercent < 100 ? markdownPercent / 100 : 0.1,
      // Change this value to restart today's store checks with the current settings.
      restartChecks: raw.restartChecks ? String(raw.restartChecks) : null,
    },
    errors,
  };
}

/**
 * The settings checked against the departments the retailer actually has.
 * @param {string[]} available department names from the retailer's taxonomy
 */
export function describeScanConfig({ config, errors }, available = []) {
  if (!config) return { ok: false, errors };
  const known = new Set(available);
  const unknownDepartments = available.length ? config.departments.filter((d) => !known.has(d)) : [];
  return { ok: errors.length === 0 && unknownDepartments.length === 0, errors, unknownDepartments, config, availableDepartments: available };
}
