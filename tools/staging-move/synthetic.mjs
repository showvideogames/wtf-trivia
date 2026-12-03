// SYNTHETIC fixture content for the staging-move rehearsal. Every title,
// category, clue and image here is invented for the test ("Zorblax", "Fixture
// Fjord" ...); none of it is, or is derived from, a real WTF puzzle, and it
// is deliberately distinct from supabase/seed.sql's demo puzzles. Ids start
// with "fx-" so a fixture row can never be mistaken for real content.

import { deflateSync } from "node:zlib";

const day = (base, offset) => {
  const d = new Date(`${base}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};

const q = (id, itemText, correctCategory, extra = {}) => ({
  id, itemText, correctCategory, flavorCopy: "", explanationCopy: "", imageUrl: "", imageAlt: "", imageSource: "", ...extra,
});

/** A tiny valid PNG (solid colour), generated, so a binary asset is part of the file checks. */
export function tinyPng(r, g, b) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0); ihdr.writeUInt32BE(4, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.concat(Array.from({ length: 4 }, () => Buffer.from([0, r, g, b, r, g, b, r, g, b, r, g, b])));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const svg = (label, colour) => Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="${colour}"/><text x="4" y="36" font-size="10">${label}</text></svg>\n`,
);

/** The synthetic wtf-images objects: name → bytes. One is deliberately unreferenced by content. */
export function syntheticAssets() {
  return new Map([
    // fx-001 (archive): poster and both category images
    ["fx/header-zorblax.svg", svg("FX-1", "#ffcc00")],
    ["fx/cat-a-zorblax.svg", svg("A", "#ff6699")],
    ["fx/cat-b-zorblax.svg", svg("B", "#33ccff")],
    // fx-003 (archive): wide + silhouette, and a DORMANT prompt picture (Picture Quiz off)
    ["fx/wide-fjord.png", tinyPng(10, 120, 200)],
    ["fx/silhouette-fjord.png", tinyPng(20, 20, 20)],
    ["fx/dormant-prompt.png", tinyPng(90, 90, 160)],
    // fx-004 (picture quiz): prompt pictures and one reveal
    ["fx/picture/q1-teapot.png", tinyPng(200, 100, 50)],
    ["fx/picture/q2-kazoo.png", tinyPng(50, 200, 100)],
    ["fx/picture/q1-reveal.png", tinyPng(210, 180, 40)],
    // fx-005 (today): poster, wide, both category images, reveals
    ["fx/today-poster.svg", svg("TODAY", "#ff9a3c")],
    ["fx/today-wide.png", tinyPng(255, 154, 60)],
    ["fx/today-a.svg", svg("PLAUS", "#2fd3c2")],
    ["fx/today-b.svg", svg("IMPL", "#ff5c8a")],
    ["fx/today-reveal-q1.png", tinyPng(120, 40, 200)],
    ["fx/today-reveal-q3.png", tinyPng(40, 200, 120)],
    // fx-006 (tomorrow): the Tomorrow teaser silhouette
    ["fx/tomorrow-silhouette.png", tinyPng(5, 5, 5)],
    ["fx/orphan-unused.svg", svg("ORPHAN", "#999999")],
  ]);
}

/** Intentional references OUTSIDE our storage: must survive the move and the rebase byte-for-byte. */
export const EXTERNAL_REVEAL = "https://images.example.org/fixture/external-reveal.png";
export const EXTERNAL_ORIGINAL = "https://images.example.org/fixture/original-before-archiving.png";
export const PROVENANCE_TEXT = "Via Example Commons (fixture credit)";

/**
 * The synthetic games rows (all transferable columns). `today` is YYYY-MM-DD;
 * `origin` is the SOURCE stack's storage origin, so image values look exactly
 * like Studio-uploaded ones (<origin>/storage/v1/object/public/wtf-images/<name>).
 */
export function syntheticGames(today, origin) {
  const img = (name) => `${origin}/storage/v1/object/public/wtf-images/${name}`;
  const base = {
    category_a_color: "#FF9A3C", category_b_color: "#3CC8FF", category_a_image: null, category_b_image: null, header_image: null,
    category_a_share_name: null, category_b_share_name: null, tags: [], category_a_subtitle: null, category_b_subtitle: null,
    category_a_button_name: null, category_b_button_name: null, picture_quiz: false, wide_image: null, silhouette_image: null,
    created_at: "2026-01-02T03:04:05.123456Z", updated_at: "2026-01-02T03:04:05.123456Z",
  };
  return [
    { ...base, id: "fx-001", slug: "fixture-zorblax-or-fjord", date: day(today, -5), status: "published", theme_title: "FIXTURE: Zorblax or Fjord?",
      category_a: "Zorblax (made up)", category_b: "Fixture Fjord", category_a_image: img("fx/cat-a-zorblax.svg"), category_b_image: img("fx/cat-b-zorblax.svg"),
      header_image: img("fx/header-zorblax.svg"), tags: ["fixture", "made-up"],
      questions: [q("q1", "Glimbo the Mild", "A"), q("q2", "Lake Nonsuch", "B"), q("q3", "Snorf ℵ émoji 🧪", "A")] },
    { ...base, id: "fx-002", slug: "fixture-quotes-and-slashes", date: day(today, -4), status: "published", theme_title: "FIXTURE: \"Quotes\" & back\\slashes",
      category_a: "It's an apostrophe", category_b: "Line\nbreak", category_a_share_name: "Apostrophes", category_b_share_name: "Breaks",
      category_a_subtitle: "sub A", category_b_subtitle: "sub B", category_a_button_name: "Btn A", category_b_button_name: "Btn B",
      updated_at: "2026-02-03T04:05:06.000001Z",
      questions: [q("q1", "Tab\there", "B", { flavorCopy: "{\"json\":\"inside\"}" }), q("q2", "Null-ish \\u0000 text", "A")] },
    { ...base, id: "fx-003", slug: "fixture-wide-art", date: day(today, -3), status: "published", theme_title: "FIXTURE: Wide Art Day",
      category_a: "Wide", category_b: "Narrow", wide_image: img("fx/wide-fjord.png"), silhouette_image: img("fx/silhouette-fjord.png"),
      // Picture Quiz is OFF, yet a prompt picture is kept (dormant): it must move and be rebased all the same.
      questions: [q("q1", "Panorama of nothing", "A", { questionImage: img("fx/dormant-prompt.png"), questionImageAlt: "a made-up panorama" }), q("q2", "A sliver", "B")] },
    { ...base, id: "fx-004", slug: "fixture-picture-quiz", date: day(today, -1), status: "published", theme_title: "FIXTURE: Picture Quiz",
      category_a: "Kitchen", category_b: "Band", picture_quiz: true,
      questions: [q("q1", "Teapot", "A", { questionImage: img("fx/picture/q1-teapot.png"), questionImageAlt: "a made-up teapot", imageUrl: img("fx/picture/q1-reveal.png"), imageAlt: "teapot reveal" }),
        q("q2", "Kazoo", "B", { questionImage: img("fx/picture/q2-kazoo.png"), questionImageAlt: "a made-up kazoo" })] },
    { ...base, id: "fx-005", slug: "fixture-today", date: today, status: "published", theme_title: "FIXTURE: Today's Made-Up Quiz",
      category_a: "Plausible", category_b: "Implausible", tags: ["fixture"],
      header_image: img("fx/today-poster.svg"), wide_image: img("fx/today-wide.png"),
      category_a_image: img("fx/today-a.svg"), category_b_image: img("fx/today-b.svg"),
      questions: [
        q("q1", "A spoon that hums", "B", { imageUrl: img("fx/today-reveal-q1.png"), imageAlt: "a humming spoon" }),
        // An intentional EXTERNAL reveal with its credit: never rewritten.
        q("q2", "A chair", "A", { imageUrl: EXTERNAL_REVEAL, imageAlt: "a chair", imageSource: PROVENANCE_TEXT }),
        // Archived from an outside link: the provenance (originalImageUrl, imageSource) is kept as it was.
        q("q3", "Moon cheese", "B", { imageUrl: img("fx/today-reveal-q3.png"), imageAlt: "moon cheese", originalImageUrl: EXTERNAL_ORIGINAL, imageSource: PROVENANCE_TEXT }),
      ] },
    { ...base, id: "fx-006", slug: "fixture-tomorrow-unreleased", date: day(today, 1), status: "published", theme_title: "FIXTURE: Tomorrow (unreleased stand-in)",
      category_a: "Later", category_b: "Sooner", silhouette_image: img("fx/tomorrow-silhouette.png"), questions: [q("q1", "Not yet", "A")] },
    { ...base, id: "fx-007", slug: null, date: "", status: "draft", theme_title: "FIXTURE: Draft without a date",
      category_a: "Draft A", category_b: "Draft B", questions: [] },
    { ...base, id: "fx-008", slug: "fixture-retired", date: day(today, -30), status: "retired", theme_title: "FIXTURE: Retired",
      category_a: "Old", category_b: "Older", questions: [q("q1", "Fossil", "B")] },
  ];
}
