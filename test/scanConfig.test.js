import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeScanConfig, loadScanConfig } from '../src/lib/scanConfig.js';

const write = (obj) => {
  const path = join(mkdtempSync(join(tmpdir(), 'scan-')), 'store-scan.json');
  writeFileSync(path, typeof obj === 'string' ? obj : JSON.stringify(obj));
  return path;
};

test('the shipped settings file is valid', () => {
  const loaded = loadScanConfig();
  assert.deepEqual(loaded.errors, []);
  const { config } = loaded;
  assert.equal(config.stores.length, 24);
  assert.deepEqual(config.dailyStores, ['573', '4590', '1599', '96']);
  assert.ok(config.departments.includes('Home'));
  assert.deepEqual([config.schedule.productListHour, config.schedule.storeChecksHour, config.schedule.endHour], [4, 5, 23 + 55 / 60]);
  assert.deepEqual(config.walkDepartments, ['Seasonal', 'Household Essentials', 'Food']);
  assert.deepEqual([config.dealFeeds, config.tier3Subcategories, config.markdownGap], [true, true, 0.1]);
});

test('defaults, and misspelled departments are flagged', () => {
  const loaded = loadScanConfig(write({ stores: [{ id: '573' }, { id: '4590' }], departments: ['Home', 'Toys', 'Toyz', 'Home'], dealFeeds: false }));
  assert.deepEqual(loaded.errors, []);
  assert.deepEqual(loaded.config.baseFilters, ['retailer_type:Walmart', 'fulfillment_method:In-store']);
  assert.deepEqual(loaded.config.tierFilters[2], ['special_offers:Rollback', 'special_offers:Reduced Price']);
  assert.equal(loaded.config.schedule.tier3RebuildDay, 'Monday');
  assert.equal(loaded.config.dealFeeds, false);
  const d = describeScanConfig(loaded, ['Home', 'Toys', 'Baby']);
  assert.deepEqual(d.config.departments, ['Home', 'Toys', 'Toyz'], 'duplicates removed');
  assert.deepEqual(d.unknownDepartments, ['Toyz']);
  assert.equal(d.ok, false);
});

test('bad settings are reported, not thrown', () => {
  assert.match(loadScanConfig(write({ stores: [{ id: '573' }], departments: ['Toys'], walkDepartments: ['Toys', 'Baby'] })).errors.join(), /^walkDepartments: "Baby" isn't/);
  assert.match(loadScanConfig(write('{ not json')).errors[0], /Could not read/);
  const { config, errors } = loadScanConfig(write({
    stores: [{ id: 'Lee\'s Summit' }], departments: [], dailyStores: ['9'], schedule: { endAt: '8pm', tier3RebuildDay: 'Mon' },
    tiers: { 1: ['Clearance'] }, markdownPercent: 0,
  }));
  assert.equal(errors.length, 7, errors.join('; '));
  assert.deepEqual([config.schedule.endHour, config.schedule.tier3RebuildDay, config.markdownGap], [20, 'Monday', 0.1], 'falls back to the defaults');
});

test('categories.txt next to the settings: departments and left-out categories, ids give the structure', async () => {
  const { dirname } = await import('node:path');
  const { inLeftOutCategory } = await import('../src/lib/scanConfig.js');
  const path = write({ stores: [{ id: '573' }] });
  writeFileSync(join(dirname(path), 'categories.txt'), [
    '# notes start with "#" and have no [id]',
    'Home [4044]',
    '  Appliances [4044_90548]',
    '  # Bedding [4044_539103]',
    '    Sheets [4044_539103_1]', // under a left-out category: left out too
    '#   Bath [4044_539095]', // "#" at the start of the line works too
    '  # Shop All Candles [4044_7]', // a shop page: not searched, its items kept
    '# Books [3920]',
    '  Kids [3920_1]',
    'Toys [4171]',
  ].join('\n'));
  const { config, errors } = loadScanConfig(path);
  assert.deepEqual(errors, []);
  assert.deepEqual(config.departments, ['Home', 'Toys']);
  assert.deepEqual(config.leftOutCategories, ['4044_539103', '4044_539095', '4044_7']);
  assert.deepEqual(config.leftOutItemCategories, ['4044_539103', '4044_539095']);
  assert.equal(config.listedCategories.length, 9);
  const leftOut = new Set(config.leftOutCategories);
  assert.equal(inLeftOutCategory('4044_539103_1_9', leftOut), true);
  assert.equal(inLeftOutCategory('4044_90548_4047', leftOut), false);
  assert.equal(inLeftOutCategory(null, leftOut), false);
});

test('categories.txt: a line that isn\'t "Name [id]" is reported', async () => {
  const { dirname } = await import('node:path');
  const path = write({ stores: [{ id: '573' }] });
  writeFileSync(join(dirname(path), 'categories.txt'), 'Home [4044]\n  Appliances\n');
  assert.match(loadScanConfig(path).errors.join(), /line 2: expected "Name \[id\]"/);
});
