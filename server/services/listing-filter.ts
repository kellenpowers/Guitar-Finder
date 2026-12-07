// ===== Junk-listing filter (tunables) =====
// People advertise SERVICES as $0/$1 "items" — lawn care, junk removal,
// we-buy-anything. Those never belong in a flip pipeline.
export const KEEP_PRICE_MIN = 15; // below this, it's a freebie/service ad/not worth a drive

// Strong service-ad phrases. Deliberately conservative: generic words like
// "service" alone would kill real items ("service manual").
const SERVICE_AD_RE = new RegExp(
  [
    "we buy",
    "cash for (your|all|junk|cars|houses)",
    "free estimates?",
    "free quotes?",
    "licensed (and|&) insured",
    "junk removal",
    "junk haul",
    "hauling (service|available)",
    "we haul",
    "lawn (care|service|mowing)",
    "landscaping", // NOT "landscap" — that would kill landscape paintings
    "pressure washing", // NOT "pressure wash" — that would kill pressure washers for sale
    "power washing",
    "handyman",
    "tree (removal|trimming|service)",
    "gutter cleaning",
    "roofing",
    "roof (repair|replacement)",
    "appliance (repair|installation)",
    "pest control",
    "free consultation",
    "same.day service",
    "notary",
    "tax (prep|preparation|services)",
    "repair (service|shop|services)",
    "we (fix|repair|install|come to you)",
    "mobile (mechanic|detailing|notary)",
    "cleaning service",
    "house cleaning",
    "moving service",
    "movers available",
    "dj services?",
    "photo ?booth",
    "rent to own",
    "financing available",
    "no credit check",
    "call or text (now|today)",
    // Rentals: the price is a day rate, not a sale ("Dump trailer rental")
    "for rent",
    "\\brentals?\\b",
    // Locksmith/car-key ads: the photos are key-cutting machines, the "price"
    // is a service call ("All Car smart Keys, remotes, fobs")
    "locksmith",
    "(all|any) (car|auto|vehicle)s? ?(smart )?(keys?|fobs?|remotes?)",
    "keys?,? ?remotes?,? ?(and |& )?fobs?",
    "keys? (made|cut|copied|programmed)",
    "key (cutting|programming|duplication|replacement)",
  ].join("|"),
  "i"
);

export function isServiceAd(title: string): boolean {
  return SERVICE_AD_RE.test(title);
}

export function isJunkListing(title: string, price: number): boolean {
  return price < KEEP_PRICE_MIN || isServiceAd(title);
}

// ===== Condition discount (owner's point, Dec 2026) =====
// Facebook gear sold "for parts", "doesn't power on", or "as-is" is worth a
// fraction of the WORKING comps the valuer prices against — the estimate must
// take the haircut before the Flip Score ever sees it.
export const PARTS_VALUE_FACTOR = 0.35; // broken/parts-only: roughly a third of working value
export const NEEDS_WORK_VALUE_FACTOR = 0.7; // as-is/untested/needs-repair: still a real discount

const PARTS_RE = new RegExp(
  "\\b(?:" +
    [
      "for parts", "parts only", "not working", "non[- ]?working", "broken",
      "doesn[’']?t (?:work|power on|turn on)", "won[’']?t (?:work|power on|turn on)",
      // bare "dead"/"blown" would hit the GOOD phrases "dead quiet" and
      // "blown away" — require the damaged part
      "no power", "dead (?:unit|channel|pixel|battery|short)",
      "blown (?:speaker|driver|fuse|channel|tweeter|woofer|transformer|output)",
      "cracked", "water damage(?:d)?",
      "repair only", "salvage", "bad (?:screen|board|motor|channel)",
    ].join("|") +
    ")\\b",
  "i"
);
const NEEDS_WORK_RE = new RegExp(
  "\\b(?:" +
    [
      "as[- ]?is", "untested", "needs? (?:repair|work|service|servicing|fixing|tlc)",
      "doesn[’']?t read", "intermittent", "missing (?:parts?|pieces?|knobs?|cord|remote)",
    ].join("|") +
    ")\\b",
  "i"
);

export function conditionFactor(text: string): { factor: number; note: string | null } {
  if (PARTS_RE.test(text)) return { factor: PARTS_VALUE_FACTOR, note: "parts/broken" };
  if (NEEDS_WORK_RE.test(text)) return { factor: NEEDS_WORK_VALUE_FACTOR, note: "as-is/needs work" };
  return { factor: 1, note: null };
}

// The value estimate comes from WORKING comps — scale it by the listing's own
// stated condition. Used everywhere a listing's market value is recorded.
export function conditionAdjustedValue(
  listing: { title: string; description?: string | null },
  estimatedValue: number
): number {
  const { factor } = conditionFactor(`${listing.title} ${listing.description || ""}`);
  return Math.round(estimatedValue * factor);
}

// ===== Off-niche guard (owner's niches, Nov 2026) =====
// Discovery stays on music gear, pro/commercial audio, cameras, and
// electronics. The marketplace category pages still surface furniture and
// decor (antique furniture sets especially) — block the obvious ones. Whole-
// word matched so "speaker cabinet" and "rugged case" stay safe.
const OFF_NICHE_RE = new RegExp(
  "\\b(?:" +
    [
      "furniture", "dresser", "armoire", "hutch", "credenza", "nightstands?",
      "dining (set|table|chairs)", "coffee table", "end tables?", "side table",
      "couch", "sofa", "sectional", "loveseat", "recliner", "ottoman",
      "bed ?frame", "headboard", "mattress", "bookcase", "bookshelf",
      "china (cabinet|set)", "curio", "wardrobe", "bar ?stools?",
      "patio (set|furniture)", "rocking chair", "futon", "chandelier",
      "rugs?", "quilt", "dolls?", "dollhouse", "figurines?", "vases?",
      "flatware", "silverware", "dinnerware", "glassware",
    ].join("|") +
    ")\\b",
  "i"
);

export function isOffNiche(title: string): boolean {
  return OFF_NICHE_RE.test(title);
}

// ===== Repeated-ad spam (tunables) =====
// The same distinctive title posted again and again in DIFFERENT places is a
// service ad blasted at every city (the key-fob locksmith pattern), not five
// identical items for sale. Short generic titles ("Electric guitar") repeat
// naturally and are left alone.
export const REPEAT_AD_MIN_COPIES = 3;
export const REPEAT_AD_MIN_TITLE_LEN = 20;

// Pure, for tests: which (lowercased, trimmed) titles in this set are spam.
export function repeatedAdTitles(
  rows: { title: string; location?: string | null }[]
): Set<string> {
  const copies = new Map<string, number>();
  const places = new Map<string, Set<string>>();
  for (const r of rows) {
    const t = r.title.trim().toLowerCase();
    if (t.length < REPEAT_AD_MIN_TITLE_LEN) continue;
    copies.set(t, (copies.get(t) || 0) + 1);
    if (!places.has(t)) places.set(t, new Set());
    if (r.location) places.get(t)!.add(r.location.trim().toLowerCase());
  }
  const spam = new Set<string>();
  for (const [t, n] of copies) {
    if (n >= REPEAT_AD_MIN_COPIES && (places.get(t)?.size || 0) >= 2) spam.add(t);
  }
  return spam;
}
