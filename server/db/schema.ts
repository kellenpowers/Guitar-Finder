import type Database from "better-sqlite3";
import { KEEP_PRICE_MIN, isServiceAd, isOffNiche, repeatedAdTitles, conditionFactor } from "../services/listing-filter.js";
import { normalizeQuery } from "../services/relevance.js";

export function initSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS saved_searches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      query TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT '',
      max_price REAL,
      min_deal_score INTEGER NOT NULL DEFAULT 0,
      location TEXT NOT NULL DEFAULT '',
      radius_miles INTEGER NOT NULL DEFAULT 25,
      is_active INTEGER NOT NULL DEFAULT 1,
      cron_schedule TEXT NOT NULL DEFAULT '*/30 * * * *',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS listings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      search_id INTEGER NOT NULL REFERENCES saved_searches(id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      external_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      price REAL NOT NULL,
      image_url TEXT NOT NULL DEFAULT '',
      listing_url TEXT NOT NULL,
      location TEXT NOT NULL DEFAULT '',
      posted_at TEXT,
      scraped_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(source, external_id)
    );

    CREATE TABLE IF NOT EXISTS market_prices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      listing_id INTEGER NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
      query TEXT NOT NULL,
      estimated_market_value REAL NOT NULL,
      reverb_listings TEXT NOT NULL DEFAULT '[]',
      checked_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS geocache (
      place TEXT PRIMARY KEY,
      lat REAL NOT NULL,
      lon REAL NOT NULL
    );

    CREATE TABLE IF NOT EXISTS valuation_cache (
      query TEXT PRIMARY KEY,
      estimated_value REAL,
      value_source TEXT,
      sales_per_week REAL,
      comparables TEXT NOT NULL DEFAULT '[]',
      checked_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS routecache (
      place TEXT NOT NULL,
      home TEXT NOT NULL,
      drive_miles REAL NOT NULL,
      drive_minutes REAL NOT NULL,
      PRIMARY KEY (place, home)
    );

    CREATE INDEX IF NOT EXISTS idx_listings_search_id ON listings(search_id);
    CREATE INDEX IF NOT EXISTS idx_listings_source_external ON listings(source, external_id);
    CREATE INDEX IF NOT EXISTS idx_market_prices_listing_id ON market_prices(listing_id);
  `);

  migrateSourceCheck(db);
  migrateValueSource(db);
  purgeDollarServiceAds(db);
  purgeBadgeTitleRows(db);
  purgeServiceSpamRows(db);
  purgeOffNicheRows(db);
  rescoreConditionFlaggedRows(db);
  purgeNonFacebookRows(db);
}

// One-time cleanup #6 (Dec 2026): the owner buys from Facebook Marketplace
// only. Scraping other sources is already off (FIND_SOURCES); this clears the
// eBay/Reverb find backlog that would otherwise linger in the dashboard and
// hog the publish for days of freshness window.
function purgeNonFacebookRows(db: Database.Database): void {
  const done = db
    .prepare("SELECT value FROM settings WHERE key = 'non_fb_rows_purged'")
    .get();
  if (done) return;
  const result = db.prepare("DELETE FROM listings WHERE source != 'facebook'").run();
  db.prepare("INSERT INTO settings (key, value) VALUES ('non_fb_rows_purged', '1')").run();
  if (result.changes > 0) {
    console.log(`Purged ${result.changes} non-Facebook find rows (owner buys from FB Marketplace only).`);
  }
}

// One-time cleanup #5 (Dec 2026): listings that say "for parts"/"as-is" were
// valued against WORKING comps. Drop their value rows — the next sweep
// re-values them with the condition discount (cache hits, so it's cheap).
function rescoreConditionFlaggedRows(db: Database.Database): void {
  const done = db
    .prepare("SELECT value FROM settings WHERE key = 'condition_rescored'")
    .get();
  if (done) return;
  const rows = db.prepare("SELECT id, title, description FROM listings").all() as {
    id: number;
    title: string;
    description: string | null;
  }[];
  const flagged = rows.filter((r) => conditionFactor(`${r.title} ${r.description || ""}`).factor < 1);
  const del = db.prepare("DELETE FROM market_prices WHERE listing_id = ?");
  for (const r of flagged) del.run(r.id);
  db.prepare("INSERT INTO settings (key, value) VALUES ('condition_rescored', '1')").run();
  if (flagged.length > 0) {
    console.log(`Queued ${flagged.length} parts/as-is listings for re-valuation with the condition discount.`);
  }
}

// One-time cleanup #4 (Nov 2026): the owner narrowed discovery to his niches
// (music gear, pro audio, cameras, electronics) — clear the furniture and
// decor already found so the dashboard reflects the new focus immediately.
function purgeOffNicheRows(db: Database.Database): void {
  const done = db
    .prepare("SELECT value FROM settings WHERE key = 'off_niche_purged'")
    .get();
  if (done) return;
  const rows = db.prepare("SELECT id, title FROM listings").all() as { id: number; title: string }[];
  const junk = rows.filter((r) => isOffNiche(r.title));
  const del = db.prepare("DELETE FROM listings WHERE id = ?");
  for (const r of junk) del.run(r.id);
  db.prepare("INSERT INTO settings (key, value) VALUES ('off_niche_purged', '1')").run();
  if (junk.length > 0) console.log(`Purged ${junk.length} off-niche rows (furniture, decor).`);
}

// One-time cleanup #3 (Oct 2026): locksmith key-fob ads, rentals, and
// same-title-many-cities spam slipped past the old filter and got VALUED
// (key-cutting machines priced the "items" at $449). Delete the rows and the
// poisoned valuation-cache entries; the strengthened filter keeps new ones out.
function purgeServiceSpamRows(db: Database.Database): void {
  const done = db
    .prepare("SELECT value FROM settings WHERE key = 'service_spam_purged'")
    .get();
  if (done) return;
  const rows = db.prepare("SELECT id, title, location FROM listings").all() as {
    id: number;
    title: string;
    location: string | null;
  }[];
  const spamTitles = repeatedAdTitles(rows);
  const junk = rows.filter(
    (r) => isServiceAd(r.title) || spamTitles.has(r.title.trim().toLowerCase())
  );
  const delListing = db.prepare("DELETE FROM listings WHERE id = ?");
  const delCache = db.prepare("DELETE FROM valuation_cache WHERE query = ?");
  const seenQueries = new Set<string>();
  for (const r of junk) {
    delListing.run(r.id);
    const q = normalizeQuery(r.title);
    if (q && !seenQueries.has(q)) {
      seenQueries.add(q);
      delCache.run(q);
    }
  }
  // Every ebay_asking value so far was computed with the looser comp filter
  // (generic violins pricing a John Juzek). Drop them all — sweeps re-value
  // with the identity-token filter, politely capped per run.
  const redo = db
    .prepare("DELETE FROM market_prices WHERE value_source = 'ebay_asking'")
    .run();
  db.prepare("DELETE FROM valuation_cache WHERE value_source = 'ebay_asking'").run();
  db.prepare("INSERT INTO settings (key, value) VALUES ('service_spam_purged', '1')").run();
  if (junk.length > 0 || redo.changes > 0) {
    console.log(
      `Purged ${junk.length} service/spam ad rows (rentals, key-fob locksmiths, repeated ads), ` +
        `${seenQueries.size} poisoned cache entries, and queued ${redo.changes} eBay-asking values for re-estimation with the stricter comp filter.`
    );
  }
}

// One-time cleanup #2: a Facebook layout change briefly made every card parse
// its "Just listed" badge as the title, so those rows carry garbage titles and
// valuations run against the query "Just listed". Delete them (live items get
// re-found with correct titles next sweep), drop the poisoned valuation cache
// entries, and clear pre-filter rows under the junk price floor.
function purgeBadgeTitleRows(db: Database.Database): void {
  const done = db
    .prepare("SELECT value FROM settings WHERE key = 'badge_rows_purged'")
    .get();
  if (done) return;
  const badges = ["just listed", "just relisted", "price drop", "reduced", "sponsored", "free", "pending", "new"];
  const ph = badges.map(() => "?").join(",");
  const titles = db.prepare(`DELETE FROM listings WHERE lower(title) IN (${ph})`).run(...badges);
  const cheap = db.prepare("DELETE FROM listings WHERE price < ?").run(KEEP_PRICE_MIN);
  db.prepare(`DELETE FROM valuation_cache WHERE lower(query) IN (${ph})`).run(...badges);
  db.prepare("INSERT INTO settings (key, value) VALUES ('badge_rows_purged', '1')").run();
  if (titles.changes > 0 || cheap.changes > 0) {
    console.log(
      `Purged ${titles.changes} mis-parsed "Just listed" rows and ${cheap.changes} under-$${KEEP_PRICE_MIN} junk rows.`
    );
  }
}

// One-time cleanup: free/$1 "listings" are service ads, never flippable items
function purgeDollarServiceAds(db: Database.Database): void {
  const done = db
    .prepare("SELECT value FROM settings WHERE key = 'junk_ads_purged'")
    .get();
  if (done) return;
  const result = db.prepare("DELETE FROM listings WHERE price <= 1").run();
  db.prepare("INSERT INTO settings (key, value) VALUES ('junk_ads_purged', '1')").run();
  if (result.changes > 0) {
    console.log(`Purged ${result.changes} free/$1 service-ad listings.`);
  }
}

// Adds market_prices.value_source (which data backed the estimate) and
// market_prices.sales_per_week (how fast the item sells) to older DBs
function migrateValueSource(db: Database.Database): void {
  const cols = db.prepare("PRAGMA table_info(market_prices)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "value_source")) {
    db.exec("ALTER TABLE market_prices ADD COLUMN value_source TEXT NOT NULL DEFAULT ''");
  }
  if (!cols.some((c) => c.name === "sales_per_week")) {
    db.exec("ALTER TABLE market_prices ADD COLUMN sales_per_week REAL");
  }

  const listingCols = db.prepare("PRAGMA table_info(listings)").all() as Array<{ name: string }>;
  if (!listingCols.some((c) => c.name === "distance_miles")) {
    db.exec("ALTER TABLE listings ADD COLUMN distance_miles REAL");
  }
  if (!listingCols.some((c) => c.name === "seller_name")) {
    // null = not looked up yet, '' = looked up and not found
    db.exec("ALTER TABLE listings ADD COLUMN seller_name TEXT");
  }
  if (!listingCols.some((c) => c.name === "delisted_at")) {
    // Set when a re-check finds the marketplace listing gone (sold/removed)
    db.exec("ALTER TABLE listings ADD COLUMN delisted_at TEXT");
  }
  if (!listingCols.some((c) => c.name === "live_checked_at")) {
    db.exec("ALTER TABLE listings ADD COLUMN live_checked_at TEXT");
  }
  if (!listingCols.some((c) => c.name === "drive_minutes")) {
    db.exec("ALTER TABLE listings ADD COLUMN drive_minutes REAL");
    // Old distances were straight-line; null them so the next pass recomputes
    // everything with real driving routes
    db.exec("UPDATE listings SET distance_miles = NULL");
  }
}

// Older databases restricted listings.source to ('facebook', 'craigslist'),
// which rejects eBay rows. SQLite can't drop a CHECK constraint, so rebuild
// the table once if the old constraint is present.
function migrateSourceCheck(db: Database.Database): void {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'listings'")
    .get() as { sql: string } | undefined;
  if (!row || !row.sql.includes("CHECK(source IN")) return;

  console.log("Migrating listings table to allow new sources...");
  db.exec(`
    PRAGMA foreign_keys = OFF;
    BEGIN;
    CREATE TABLE listings_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      search_id INTEGER NOT NULL REFERENCES saved_searches(id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      external_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      price REAL NOT NULL,
      image_url TEXT NOT NULL DEFAULT '',
      listing_url TEXT NOT NULL,
      location TEXT NOT NULL DEFAULT '',
      posted_at TEXT,
      scraped_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(source, external_id)
    );
    INSERT INTO listings_new SELECT * FROM listings;
    DROP TABLE listings;
    ALTER TABLE listings_new RENAME TO listings;
    CREATE INDEX IF NOT EXISTS idx_listings_search_id ON listings(search_id);
    CREATE INDEX IF NOT EXISTS idx_listings_source_external ON listings(source, external_id);
    COMMIT;
    PRAGMA foreign_keys = ON;
  `);
}
