// Writes config/categories.txt: Walmart's category tree, indented, where a "#"
// in front of a category leaves it (and everything under it) out of the store
// checks. Choices already in the file are kept; categories new to the tree
// start out included under an included parent (a new department starts out
// left out).
//   node scripts/categories.mjs [levels]
// levels: 2 (default) = departments and their categories, ~2,000 lines; 3 adds
// subcategories (~21,000 lines). Categories deeper than the file follow their parent.
// Reads the tree from the live site (the Walmart API needs the keys Render has).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { SHOP_PAGES, parseCategoryTree } from '../src/lib/scanConfig.js';

const FILE = new URL('../config/categories.txt', import.meta.url);
const SITE = process.env.SITE_URL || 'https://clearance-tracker.onrender.com';
const levels = Number(process.argv[2] ?? 2);
// Top-level entries that are site sections or services, not shelf products.
const NOT_PRODUCTS = /^(help|ideas|feature|gift registry|gifts & registry|services|photo center|shop by brand|new arrivals|savings|character shop|personalized gifts|pharmacy|walmart moneycenter|walmart for business|shop by tv show|shop by movie)$/i;

const res = await fetch(`${SITE}/api/walmart/debug/taxonomy?tree=${levels}`);
if (!res.ok) throw new Error(`taxonomy: HTTP ${res.status}`);
const tree = (await res.json()).children;

// Earlier choices, by category id: true = left out.
const before = existsSync(FILE) ? parseCategoryTree(readFileSync(FILE, 'utf8')).nodes : [];
const leftOut = new Map(before.map((n) => [n.id, n.commented]));
const firstTime = !before.length;
// Starting choices the first time: the departments the old settings had.
const oldDepartments = firstTime ? JSON.parse(readFileSync(new URL('../config/store-scan.json', import.meta.url), 'utf8')).departments ?? [] : [];

const lines = [
  "# Walmart's category tree, for the store checks (see config/README.md).",
  '#',
  '# One category per line with its Walmart id in [brackets], indented two spaces',
  '# per level under its parent; departments start at the left edge.',
  '#',
  '# To leave a category out, put "#" in front of its name, e.g.',
  '#   "  # Bedding [4044_539095]"',
  '# It and everything under it are then left out of the searches, the nightly',
  '# new listings and the store checks (deal pages: whole departments). Remove the',
  '# "#" to put it back. Lines under a left-out category are left out too, even',
  '# without their own "#". Shop pages (brand shops, deals, "Shop All ...")',
  '# start out with a "#": not searched, since their items sit in categories too,',
  '# but items Walmart files under one are still kept.',
  '#',
  `# Shown ${levels} levels deep; deeper categories follow the category above them.`,
  `# Refresh from Walmart (keeps these choices): node scripts/categories.mjs ${levels}`,
  `# Written ${new Date().toISOString().slice(0, 10)}.`,
  '',
];
let counts = { included: 0, leftOut: 0 };
const write = (node, depth) => {
  const known = leftOut.has(node.id);
  const out = known ? leftOut.get(node.id)
    : depth === 0 ? (firstTime ? !oldDepartments.includes(node.name) : true)
    : SHOP_PAGES.test(node.name);
  if (depth === 0 && NOT_PRODUCTS.test(node.name) && !known) return; // site sections aren't listed at all
  lines.push(`${'  '.repeat(depth)}${out ? '# ' : ''}${node.name} [${node.id}]`);
  counts[out ? 'leftOut' : 'included'] += 1;
  for (const child of node.children ?? []) write(child, depth + 1);
};
for (const dept of [...tree].sort((a, b) => a.name.localeCompare(b.name))) {
  write(dept, 0);
  lines.push('');
}
writeFileSync(FILE, `${lines.join('\n').trimEnd()}\n`);
console.log(`config/categories.txt: ${counts.included} categories included, ${counts.leftOut} marked left out (${lines.length} lines)`);
