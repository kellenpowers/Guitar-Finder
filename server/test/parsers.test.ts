import { describe, it, expect } from "vitest";
import { parseCardLines, citySlug } from "../scrapers/facebook.js";
import { parseEbayHtml, computeSalesPerWeek, mapBrowseItem } from "../scrapers/ebay.js";
import { parseCraigslistHtml } from "../scrapers/craigslist.js";
import { scoreDeal } from "../services/deal-scorer.js";
import { estimateProfit, RESALE_FEE_PCT, SHIPPING_EST } from "../services/profit.js";
import { filterRelevant, significantTokens, normalizeQuery } from "../services/relevance.js";
import { trimOutliers, median } from "../services/stats.js";
import { computeFlipScore, distancePart } from "../services/flip-score.js";
import { haversineMiles } from "../services/distance.js";

describe("parseCardLines (Facebook/OfferUp card text)", () => {
  it("parses price, title, and location", () => {
    expect(parseCardLines(["$500", "Canon AE-1 camera", "Savannah, GA"])).toEqual({
      price: 500,
      title: "Canon AE-1 camera",
      location: "Savannah, GA",
    });
  });

  it("handles commas in prices", () => {
    expect(parseCardLines(["$1,200", "Fender Stratocaster"])?.price).toBe(1200);
  });

  it("handles a missing location", () => {
    const parsed = parseCardLines(["$300", "Shure SM7B"]);
    expect(parsed?.location).toBe("");
  });

  it("returns null when there is no usable title", () => {
    expect(parseCardLines(["$50"])).toBeNull();
    expect(parseCardLines([])).toBeNull();
  });

  it("ignores blank lines", () => {
    expect(parseCardLines(["", "$75", "", "Boss pedal", " "])?.title).toBe("Boss pedal");
  });

  it("skips cards badged Sold or Pending", () => {
    expect(parseCardLines(["Sold", "$500", "Canon AE-1 camera", "Savannah, GA"])).toBeNull();
    expect(parseCardLines(["$500", "Canon AE-1 camera", "PENDING"])).toBeNull();
    expect(parseCardLines(["$500", "Sold out sign vintage", "Savannah, GA"])).not.toBeNull();
  });

  it("never uses badge lines like 'Just listed' as the title", () => {
    expect(parseCardLines(["Just listed", "$1,200", "Nintendo Switch OLED", "Savannah, GA"])).toEqual({
      price: 1200,
      title: "Nintendo Switch OLED",
      location: "Savannah, GA",
    });
    expect(parseCardLines(["$80", "Just relisted", "Beige RCA cables"])?.title).toBe("Beige RCA cables");
    expect(parseCardLines(["Free", "Old couch", "Pooler, GA"])?.price).toBe(0);
    expect(parseCardLines(["Just listed", "$50"])).toBeNull();
  });

  it("takes only the current price when a price-drop card merges both", () => {
    expect(parseCardLines(["$900$1,200", "Gibson Les Paul Studio"])?.price).toBe(900);
  });
});

describe("parseEbayHtml", () => {
  const card = (id: string, title: string, price: string) => `
    <li class="s-item">
      <a class="s-item__link" href="https://www.ebay.com/itm/${id}?hash=x"></a>
      <div class="s-item__title">${title}</div>
      <span class="s-item__price">${price}</span>
      <div class="s-item__image"><img src="https://i.ebayimg.com/${id}.jpg"/></div>
    </li>`;

  it("parses listings and skips the 'Shop on eBay' placeholder", () => {
    const html = `<ul>${card("111", "Shop on eBay", "$20.00")}${card("222", "Martin D-18", "$1,899.00")}</ul>`;
    const listings = parseEbayHtml(html);
    expect(listings).toHaveLength(1);
    expect(listings[0]).toMatchObject({
      externalId: "222",
      title: "Martin D-18",
      price: 1899,
      listingUrl: "https://www.ebay.com/itm/222",
    });
  });

  it("takes the first number of a price range", () => {
    const html = card("333", "Sony ZV-E10", "$550.00 to $650.00");
    expect(parseEbayHtml(html)[0].price).toBe(550);
  });

  it("skips cards without an item id", () => {
    const html = `<li class="s-item"><a class="s-item__link" href="https://www.ebay.com/other"></a><div class="s-item__title">No id</div></li>`;
    expect(parseEbayHtml(html)).toHaveLength(0);
  });

  it("extracts the sold date from sold-listing captions", () => {
    const html = `
      <li class="s-item">
        <a class="s-item__link" href="https://www.ebay.com/itm/444"></a>
        <div class="s-item__title">Canon AE-1</div>
        <span class="s-item__price">$150.00</span>
        <div class="s-item__caption"><span>Sold  Oct 5, 2026</span></div>
      </li>`;
    const [item] = parseEbayHtml(html);
    expect(item.postedAt).toContain("2026-10-05");
  });
});

describe("mapBrowseItem (eBay Browse API)", () => {
  it("maps a normal item summary", () => {
    expect(
      mapBrowseItem({
        itemId: "v1|405012345678|0",
        legacyItemId: "405012345678",
        title: "Martin D-18 Acoustic Guitar",
        price: { value: "1899.00", currency: "USD" },
        image: { imageUrl: "https://i.ebayimg.com/x.jpg" },
        itemWebUrl: "https://www.ebay.com/itm/405012345678",
        itemCreationDate: "2026-10-01T12:00:00.000Z",
      })
    ).toMatchObject({
      externalId: "405012345678",
      title: "Martin D-18 Acoustic Guitar",
      price: 1899,
      listingUrl: "https://www.ebay.com/itm/405012345678",
    });
  });

  it("falls back to the itemId middle segment without legacyItemId", () => {
    const mapped = mapBrowseItem({
      itemId: "v1|123456|0",
      title: "Thing",
      price: { value: "50" },
    });
    expect(mapped?.externalId).toBe("123456");
    expect(mapped?.listingUrl).toBe("https://www.ebay.com/itm/123456");
  });

  it("rejects items without id, title, or a positive price", () => {
    expect(mapBrowseItem({ title: "x", price: { value: "10" } })).toBeNull();
    expect(mapBrowseItem({ legacyItemId: "1", price: { value: "10" } })).toBeNull();
    expect(mapBrowseItem({ legacyItemId: "1", title: "x", price: { value: "0" } })).toBeNull();
  });
});

describe("computeSalesPerWeek", () => {
  const day = 86_400_000;
  it("computes rate from sale timestamps", () => {
    // 5 sales over 7 days = 5/week
    const now = Date.now();
    const ts = [now, now - 2 * day, now - 3 * day, now - 5 * day, now - 7 * day];
    expect(computeSalesPerWeek(ts)).toBe(5);
  });
  it("flags slow movers", () => {
    const now = Date.now();
    // 3 sales over 90 days ≈ 0.2/week
    const rate = computeSalesPerWeek([now, now - 45 * day, now - 90 * day]);
    expect(rate).toBeLessThan(0.5);
  });
  it("needs at least 3 dated sales", () => {
    expect(computeSalesPerWeek([Date.now(), Date.now() - day])).toBeNull();
    expect(computeSalesPerWeek([Date.now(), NaN, NaN])).toBeNull();
  });
});

describe("parseCraigslistHtml", () => {
  it("parses the static (no-JS) markup", () => {
    const html = `
      <li class="cl-static-search-result" title="Canon camera">
        <a href="https://savannah.craigslist.org/pho/d/x/7712345678.html">
          <div class="title">Canon camera</div>
          <div class="price">$75</div>
          <div class="location">savannah</div>
        </a>
      </li>`;
    expect(parseCraigslistHtml(html)[0]).toMatchObject({
      externalId: "7712345678",
      title: "Canon camera",
      price: 75,
      location: "savannah",
    });
  });

  it("parses the rendered app markup", () => {
    const html = `
      <li class="cl-search-result" title="Martin D18 guitar">
        <a class="cl-app-anchor posting-title" href="https://savannah.craigslist.org/msg/d/y/7798765432.html">
          <span class="label">Martin D18 guitar</span>
        </a>
        <span class="priceinfo">$2,400</span>
      </li>`;
    expect(parseCraigslistHtml(html)[0]).toMatchObject({
      externalId: "7798765432",
      title: "Martin D18 guitar",
      price: 2400,
    });
  });

  it("parses Oct-2026 gallery cards: data-pid ids, no .html links", () => {
    const html = `
      <li class="cl-search-result" data-pid="7812345678" title="Canon AE-1 camera">
        <div class="gallery-card">
          <a class="main" href="#"></a>
          <span class="label">Canon AE-1 camera</span>
          <span class="priceinfo">$120</span>
        </div>
      </li>`;
    const [item] = parseCraigslistHtml(html, "https://savannah.craigslist.org/search/ela?sort=date");
    expect(item).toMatchObject({
      externalId: "7812345678",
      title: "Canon AE-1 camera",
      price: 120,
      listingUrl: "https://savannah.craigslist.org/ela/d/flip/7812345678.html",
    });
  });

  it("dedupes listings that appear in both markups", () => {
    const html = `
      <li class="cl-static-search-result" title="Amp"><a href="https://x.craigslist.org/d/1.html"><div class="title">Amp</div></a></li>
      <li class="cl-search-result" title="Amp"><a href="https://x.craigslist.org/d/1.html"><span class="label">Amp</span></a></li>`;
    expect(parseCraigslistHtml(html)).toHaveLength(1);
  });
});

describe("scoreDeal", () => {
  it("scores a below-market listing", () => {
    expect(scoreDeal(500, 800)).toEqual({ dealScore: 38, savings: 300, savingsPercent: 37.5 });
  });

  it("clamps overpriced listings to 0", () => {
    expect(scoreDeal(900, 800)?.dealScore).toBe(0);
  });

  it("returns null without a market value", () => {
    expect(scoreDeal(500, 0)).toBeNull();
  });
});

describe("estimateProfit", () => {
  it("subtracts resale fees and shipping from the sale", () => {
    expect(estimateProfit(800, 500)).toBe(
      Math.round(800 * (1 - RESALE_FEE_PCT) - SHIPPING_EST - 500)
    );
  });
  it("goes negative when the flip loses money", () => {
    expect(estimateProfit(100, 200)).toBeLessThan(0);
  });
  it("charges the round-trip drive against the profit", () => {
    const near = estimateProfit(800, 500, 0);
    const far = estimateProfit(800, 500, 100);
    expect(near - far).toBe(130); // 200 miles round trip at $0.65/mi
  });
});

describe("distance", () => {
  it("haversine: Savannah to Atlanta is roughly 215 miles", () => {
    const miles = haversineMiles(32.0809, -81.0912, 33.749, -84.388);
    expect(miles).toBeGreaterThan(190);
    expect(miles).toBeLessThan(230);
  });
  it("distancePart: short drives are full marks, long are zero, unknown neutral", () => {
    expect(distancePart(10)).toBe(1); // 10-minute drive
    expect(distancePart(150)).toBe(0); // 2.5-hour drive
    expect(distancePart(null)).toBe(0.7);
    const mid = distancePart(70); // halfway between 20 and 120 minutes
    expect(mid).toBeCloseTo(0.5, 1);
  });
});

describe("filterRelevant (comp relevance)", () => {
  const comps = [
    { title: "DJI Osmo Action 4 Camera with accessories" },
    { title: "DJI Osmo Action 4 Standard Combo" },
    { title: "Fender Stratocaster neck plate chrome" },
    { title: "Guitar bridge saddle screws (6)" },
  ];

  it("keeps matching comps and drops unrelated ones", () => {
    const kept = filterRelevant("DJI Osmo Action 4", comps);
    expect(kept).toHaveLength(2);
    expect(kept.every((c) => c.title.includes("DJI"))).toBe(true);
  });

  it("drops guitar parts for a camera query", () => {
    expect(filterRelevant("Sony ZV-E10 mirrorless camera", comps)).toHaveLength(0);
  });

  it("ignores filler words when tokenizing", () => {
    expect(significantTokens("New Sony camera with great condition OBO")).toEqual(
      expect.arrayContaining(["sony", "camera"])
    );
    expect(significantTokens("new with for the obo")).toHaveLength(0);
  });

  it("matches despite filler in the query", () => {
    const kept = filterRelevant(
      "OBO like new DJI Osmo Action 4 great condition",
      comps
    );
    expect(kept).toHaveLength(2);
  });

  it("generic lookalikes can't price a branded item (the Juzek violin bug)", () => {
    const violinComps = [
      { title: "4/4 Violin with Case and Bow, student outfit" },
      { title: "Full size violin case bow rosin bundle" },
      { title: "John Juzek violin, Prague 1947, with case" },
      { title: "Juzek master violin with bow" },
    ];
    const kept = filterRelevant("John Juzek Violin with Case and Bow", violinComps);
    expect(kept.every((c) => /juzek/i.test(c.title))).toBe(true);
    expect(kept.length).toBe(2);
  });

  it("short tokens match whole words only — 'ae' must not match 'aerial'", () => {
    const cameraComps = [
      { title: "Canon AE-1 Program 35mm Film Camera" },
      { title: "Aerial drone photography camera kit" },
    ];
    const kept = filterRelevant("Canon AE-1 camera", cameraComps);
    expect(kept).toHaveLength(1);
    expect(kept[0].title).toContain("AE-1");
  });

  it("requires the model code to appear when the query has one", () => {
    const kept = filterRelevant("Sony ZV-E10 camera", [
      { title: "Sony Alpha a6000 Mirrorless Camera" },
    ]);
    expect(kept).toHaveLength(0);
  });
});

describe("normalizeQuery", () => {
  it("strips marketing noise and filler", () => {
    expect(normalizeQuery("WOW Must Sell!! Sony ZV-E10 camera OBO firm price")).toBe(
      "sony zv e10 camera"
    );
  });
  it("caps runaway titles at 8 significant tokens", () => {
    const q = normalizeQuery(
      "Canon AE-1 Program 35mm film camera body chrome strap manual box extra battery bundle"
    );
    expect(q.split(" ").length).toBeLessThanOrEqual(8);
  });
});

describe("trimOutliers / median", () => {
  it("drops the $1 parts sale and the $3000 bundle", () => {
    const kept = trimOutliers([1, 240, 250, 260, 270, 3000]);
    expect(kept).toEqual([240, 250, 260, 270]);
  });
  it("leaves small sets alone", () => {
    expect(trimOutliers([100, 200, 900])).toEqual([100, 200, 900]);
  });
  it("median of even and odd sets", () => {
    expect(median([100, 200])).toBe(150);
    expect(median([100, 200, 900])).toBe(200);
    expect(median([])).toBeNull();
  });
});

describe("computeFlipScore", () => {
  it("maxes out a perfect flip", () => {
    expect(
      computeFlipScore({
        estProfit: 300, price: 300, salesPerWeek: 3, valueSource: "ebay_sold", driveMinutes: 10,
      })
    ).toBe(100);
  });

  it("scores a middling flip in the middle", () => {
    // 0.45*0.5 + 0.15*0.5 + 0.2*0.5 + 0.1*0.4 + 0.1*0.7 = 0.51
    expect(
      computeFlipScore({ estProfit: 150, price: 300, salesPerWeek: null, valueSource: "reverb_asking" })
    ).toBe(51);
  });

  it("penalizes long drives", () => {
    const near = computeFlipScore({
      estProfit: 150, price: 300, salesPerWeek: 1, valueSource: "ebay_sold", driveMinutes: 15,
    })!;
    const far = computeFlipScore({
      estProfit: 150, price: 300, salesPerWeek: 1, valueSource: "ebay_sold", driveMinutes: 150,
    })!;
    expect(near - far).toBe(10); // the full distance weight
  });

  it("is 0 for unprofitable items and null without a value", () => {
    expect(
      computeFlipScore({ estProfit: -20, price: 100, salesPerWeek: 5, valueSource: "ebay_sold" })
    ).toBe(0);
    expect(
      computeFlipScore({ estProfit: null, price: 100, salesPerWeek: null, valueSource: null })
    ).toBeNull();
  });

  it("rewards high ROI on cheap items", () => {
    const cheap = computeFlipScore({ estProfit: 100, price: 50, salesPerWeek: 1, valueSource: "ebay_sold" })!;
    const pricey = computeFlipScore({ estProfit: 100, price: 1000, salesPerWeek: 1, valueSource: "ebay_sold" })!;
    expect(cheap).toBeGreaterThan(pricey);
  });
});

describe("eBay lister helpers", () => {
  it("escapes XML and extracts platform ids", async () => {
    const { xmlEscape, ebayItemIdFromUrl, reverbIdFromUrl, ebayAskPrice } = await import(
      "../services/ebay-lister.js"
    );
    expect(xmlEscape(`Gibson "Les Paul" <1959> & co`)).toBe(
      "Gibson &quot;Les Paul&quot; &lt;1959&gt; &amp; co"
    );
    expect(ebayItemIdFromUrl("https://www.ebay.com/itm/405012345678?x=1")).toBe("405012345678");
    expect(reverbIdFromUrl("https://reverb.com/item/87654321-shure-sm7b")).toBe("87654321");
    expect(ebayItemIdFromUrl(null)).toBe("");
    // Reverb-linked items get fee-matched pricing; standalone get .99 of target
    const { ebayPriceMatchingReverbNet } = await import("../services/fees.js");
    expect(ebayAskPrice(500, true)).toBe(ebayPriceMatchingReverbNet(500));
    expect(ebayAskPrice(500, false)).toBe(499.99);
  });
});

describe("eBay required item specifics", () => {
  it("fills Brand, MPN, and Model from the title", async () => {
    const { brandFromTitle, aspectValueFor } = await import("../services/ebay-lister.js");
    expect(brandFromTitle("Atlas IED AP-S15HR Power Conditioner")).toBe("Atlas");
    expect(brandFromTitle("Bose 301 Series V speakers")).toBe("Bose");
    expect(brandFromTitle("  ")).toBe("Unbranded");
    expect(aspectValueFor("Brand", "Bose 301 speakers")).toBe("Bose");
    expect(aspectValueFor("MPN", "Bose 301 speakers")).toBe("Does Not Apply");
    expect(aspectValueFor("Model", "Bose 301 Series V speakers")).toBe("301 Series V speakers");
    expect(aspectValueFor("Model", "Bose")).toBe("See Description");
    expect(aspectValueFor("Type", "Bose 301 speakers")).toBe("See Description");
  });
});

describe("isJunkListing (service-ad filter)", () => {
  it("drops free/$1 ads and service phrases regardless of price", async () => {
    const { isJunkListing, isServiceAd } = await import("../services/listing-filter.js");
    expect(isJunkListing("Lawn care - best rates!", 1)).toBe(true);
    expect(isJunkListing("Free couch", 0)).toBe(true);
    expect(isServiceAd("We buy junk cars, cash for your car today")).toBe(true);
    expect(isServiceAd("Junk removal and hauling, free estimates")).toBe(true);
    expect(isServiceAd("Pressure washing, licensed and insured")).toBe(true);
  });

  it("keeps real items, including ones with tricky words", async () => {
    const { isJunkListing, isServiceAd } = await import("../services/listing-filter.js");
    expect(isJunkListing("Fender Stratocaster", 500)).toBe(false);
    expect(isServiceAd("Mesa Boogie service manual and footswitch")).toBe(false);
    expect(isServiceAd("Pioneer DJ controller DDJ-400")).toBe(false);
    expect(isServiceAd("Car detailing kit, brand new")).toBe(false);
    expect(isServiceAd("Pressure washer 3000 PSI electric")).toBe(false);
    expect(isServiceAd("Landscape oil painting, framed")).toBe(false);
    expect(isServiceAd("Utility trailer, good for hauling")).toBe(false);
  });

  it("catches more service trades", async () => {
    const { isServiceAd } = await import("../services/listing-filter.js");
    expect(isServiceAd("Tree removal, best rates in Savannah")).toBe(true);
    expect(isServiceAd("Roofing - roof repair and replacement")).toBe(true);
    expect(isServiceAd("Gutter cleaning this week only")).toBe(true);
    expect(isServiceAd("Appliance repair, same day service")).toBe(true);
  });

  it("catches rentals and locksmith key-fob ads (the Oct 2026 dashboard junk)", async () => {
    const { isServiceAd } = await import("../services/listing-filter.js");
    expect(isServiceAd("Dump trailer rental")).toBe(true);
    expect(isServiceAd("All Car smart Keys, remotes, fobs")).toBe(true);
    expect(isServiceAd("Car keys made on the spot, all makes")).toBe(true);
    expect(isServiceAd("Key programming and cutting, mobile locksmith")).toBe(true);
    expect(isServiceAd("Bounce house for rent, weekends")).toBe(true);
  });

  it("prices in the listing's own stated condition (parts/as-is discounts)", async () => {
    const { conditionFactor, conditionAdjustedValue, PARTS_VALUE_FACTOR, NEEDS_WORK_VALUE_FACTOR } =
      await import("../services/listing-filter.js");
    // Broken/parts tier
    expect(conditionFactor("Yamaha RX-V685 receiver FOR PARTS").factor).toBe(PARTS_VALUE_FACTOR);
    expect(conditionFactor("Marantz 2270 — doesn't power on").factor).toBe(PARTS_VALUE_FACTOR);
    expect(conditionFactor("Pioneer turntable, won’t turn on").factor).toBe(PARTS_VALUE_FACTOR); // smart apostrophe
    expect(conditionFactor("Peavey head, blown channel").factor).toBe(PARTS_VALUE_FACTOR);
    expect(conditionFactor("iMac 27 cracked screen").factor).toBe(PARTS_VALUE_FACTOR);
    // As-is/needs-work tier
    expect(conditionFactor("Tascam 388 as-is, untested").factor).toBe(NEEDS_WORK_VALUE_FACTOR);
    expect(conditionFactor("Organ needs repair, was working last year").factor).toBe(NEEDS_WORK_VALUE_FACTOR);
    expect(conditionFactor("CD player missing remote").factor).toBe(NEEDS_WORK_VALUE_FACTOR);
    // Healthy listings keep full value
    expect(conditionFactor("Fender Twin Reverb, works great, no issues").factor).toBe(1);
    expect(conditionFactor("Complete drum kit, all parts included").factor).toBe(1);
    expect(conditionFactor("Comes with power supply and repair manual").factor).toBe(1);
    expect(conditionFactor("Deadmau5 poster and turntable").factor).toBe(1); // "dead" must not match inside words
    // The adjusted value rounds and uses title + description
    expect(conditionAdjustedValue({ title: "Receiver", description: "sold for parts" }, 400)).toBe(
      Math.round(400 * PARTS_VALUE_FACTOR)
    );
    expect(conditionAdjustedValue({ title: "Receiver works perfectly" }, 400)).toBe(400);
  });

  it("blocks off-niche furniture and decor, keeps the owner's niches", async () => {
    const { isOffNiche } = await import("../services/listing-filter.js");
    expect(isOffNiche("Antique furniture set, solid oak")).toBe(true);
    expect(isOffNiche("Dining table and chairs")).toBe(true);
    expect(isOffNiche("Mid-century dresser")).toBe(true);
    expect(isOffNiche("Persian rug 8x10")).toBe(true);
    expect(isOffNiche("China cabinet with glass doors")).toBe(true);
    // the niches stay: music gear, pro audio, cameras, electronics
    expect(isOffNiche("Marshall 4x12 speaker cabinet")).toBe(false);
    expect(isOffNiche("Rugged Pelican camera case")).toBe(false);
    expect(isOffNiche("QSC K12.2 powered speaker")).toBe(false);
    expect(isOffNiche("Canon AE-1 35mm film camera")).toBe(false);
    expect(isOffNiche("Vintage console stereo receiver")).toBe(false);
  });

  it("keeps real key fobs and key-adjacent items for sale", async () => {
    const { isServiceAd } = await import("../services/listing-filter.js");
    expect(isServiceAd("Car key fob for 2019 Honda Civic, OEM")).toBe(false);
    expect(isServiceAd("Honda key fob OEM remote, new battery")).toBe(false);
    expect(isServiceAd("Key West sunset framed poster")).toBe(false);
    expect(isServiceAd("Nord keyboard stand, heavy duty")).toBe(false);
  });
});

describe("repeatedAdTitles (same ad blasted across cities)", () => {
  it("flags a long title repeated in multiple places", async () => {
    const { repeatedAdTitles } = await import("../services/listing-filter.js");
    const spam = repeatedAdTitles([
      { title: "All Car smart Keys, remotes, fobs", location: "Savannah, GA" },
      { title: "All Car smart Keys, remotes, fobs", location: "Pooler, GA" },
      { title: "All Car smart Keys, remotes, fobs", location: "Bluffton, SC" },
      { title: "Fender Stratocaster", location: "Savannah, GA" },
    ]);
    expect(spam.has("all car smart keys, remotes, fobs")).toBe(true);
    expect(spam.size).toBe(1);
  });

  it("leaves short generic titles alone even when they repeat", async () => {
    const { repeatedAdTitles } = await import("../services/listing-filter.js");
    const spam = repeatedAdTitles([
      { title: "Electric guitar", location: "Savannah, GA" },
      { title: "Electric guitar", location: "Pooler, GA" },
      { title: "Electric guitar", location: "Bluffton, SC" },
    ]);
    expect(spam.size).toBe(0);
  });

  it("a seller relisting in ONE place is not spam", async () => {
    const { repeatedAdTitles } = await import("../services/listing-filter.js");
    const spam = repeatedAdTitles([
      { title: "Marshall JCM800 half stack, trades welcome", location: "Savannah, GA" },
      { title: "Marshall JCM800 half stack, trades welcome", location: "Savannah, GA" },
      { title: "Marshall JCM800 half stack, trades welcome", location: "Savannah, GA" },
    ]);
    expect(spam.size).toBe(0);
  });
});

describe("platform fee pricing", () => {
  it("matches the owner's real Reverb fees from the tracker", async () => {
    const { reverbNet } = await import("../services/fees.js");
    // Real sale: SM7B at $334 total netted $305.12 (fees $28.88). Buyer-tax
    // variance means we accept within a dollar.
    expect(Math.abs(reverbNet(334) - 305.12)).toBeLessThan(1);
  });

  it("eBay price nets the same as the Reverb price after both platforms' cuts", async () => {
    const { ebayPriceMatchingReverbNet, reverbNet: rn, EBAY_FEE_PCT, EBAY_FEE_FIXED } = await import(
      "../services/fees.js"
    );
    const reverbPrice = 500;
    const ebayPrice = ebayPriceMatchingReverbNet(reverbPrice);
    const reverbNet = rn(reverbPrice);
    const ebayNet = ebayPrice * (1 - EBAY_FEE_PCT) - EBAY_FEE_FIXED;
    expect(ebayPrice).toBeGreaterThan(reverbPrice); // eBay's cut is bigger
    expect(ebayNet).toBeGreaterThanOrEqual(reverbNet); // never nets less
    expect(ebayNet - reverbNet).toBeLessThan(2); // and only cents more
    expect(String(ebayPrice)).toMatch(/\.99$/);
  });
});

describe("citySlug", () => {
  it("lowercases and strips the state", () => {
    expect(citySlug("Savannah, GA")).toBe("savannah");
  });
  it("joins multi-word cities", () => {
    expect(citySlug("San Diego, CA")).toBe("sandiego");
  });
  it("returns empty for empty input", () => {
    expect(citySlug("")).toBe("");
  });
});
