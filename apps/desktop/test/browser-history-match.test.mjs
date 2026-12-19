import test from "node:test";
import assert from "node:assert/strict";
import { fold, prepare, search } from "../src/browser-history-match.ts";

// The address list's matching, pure: folded words against the host, the path and the title; prefix, word start, substring and subsequence;
// ranked by how well and how often and how lately; the letters that matched come back as ranges into the very strings a row draws.

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 30);
const entry = (url, title = "", visits = 1, ageDays = 0) =>
  prepare({ url, title, visits, last: NOW - ageDays * DAY });
const find = (entries, query, limit) => search(entries, query, NOW, limit);
const urls = (hits) => hits.map((hit) => hit.url);
const cut = (text, ranges) => ranges.map(([from, to]) => text.slice(from, to));

test("folding lowers case and takes accents away, and keeps where each letter came from", () => {
  const { text, start, end } = fold("Büyükada");
  assert.equal(text, "buyukada");
  assert.deepEqual(start, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(end[7], 8);
  assert.equal(fold("İstanbul ısı").text, "istanbul isi");
  assert.equal(fold("Straße").text, "strasse");
  // A letter and its accent written apart: the accent goes, and the letter's range takes it in.
  const apart = fold("üx");
  assert.equal(apart.text, "ux");
  assert.deepEqual([apart.start[0], apart.end[0]], [0, 2]);
  // Persian: the half space and the Arabic forms of two letters do not stop a match.
  assert.equal(fold("کشتی‌های").text, "کشتیهای");
  assert.equal(fold("ك").text, "ک");
  assert.equal(fold("ي").text, "ی");
  // An astral character is one letter that is two units long in the string it came from.
  const ship = fold("🚢x");
  assert.deepEqual([ship.start[ship.text.length - 1], ship.end[ship.text.length - 1]], [2, 3]);
});

test("nothing typed, or only spaces, finds nothing", () => {
  const all = [entry("https://a.com/", "A")];
  assert.deepEqual(find(all, ""), []);
  assert.deepEqual(find(all, "   "), []);
});

test("the kind of match decides first, and how often and how lately only within a kind: a page that is the prefix of what is typed is above newer, busier pages that only hold its letters", () => {
  for (const days of [10, 60, 90, 400]) {
    const entries = [entry("https://github.com/", "GitHub", 20, days)];
    for (let i = 0; i < 12; i++)
      entries.push(
        entry(`https://news.example/${i}/getting-things-hubbub`, `Giant thoughts ${i}`, 50, 0),
      );
    const hits = find(entries, "github");
    assert.equal(hits[0].url, "https://github.com/", `${days} days`);
  }
  // Within one kind the order is the visits and the days.
  const same = [
    entry("https://a.example/old", "ferry", 9, 80),
    entry("https://a.example/new", "ferry", 1, 0),
  ];
  assert.deepEqual(urls(find(same, "ferry")), ["https://a.example/new", "https://a.example/old"]);
  // Between kinds: a prefix, then the start of a word, then inside one, then the letters apart, however many visits.
  const kinds = [
    entry("https://x.example/", "the ferry", 99, 0),
    entry("https://x.example/a", "bigferry", 99, 0),
    entry("https://x.example/b", "f e r r y", 99, 0),
    entry("https://ferry.example/", "z", 1, 300),
  ];
  assert.deepEqual(urls(find(kinds, "ferry")), [
    "https://ferry.example/",
    "https://x.example/",
    "https://x.example/a",
    "https://x.example/b",
  ]);
  // With several words a page is as good as its weakest.
  const words = [
    entry("https://a.example/1", "ferry fares", 1, 0),
    entry("https://b.example/2", "ferry bigfares", 99, 0),
  ];
  assert.deepEqual(urls(find(words, "ferry fares")), [
    "https://a.example/1",
    "https://b.example/2",
  ]);
});

test("typing the scheme does not close the list: it is no word, and it is every page, until what comes after it is", () => {
  const entries = [
    entry("https://news.example/a", "The path, here this", 1, 0),
    entry("https://other.example/b", "Other", 5, 3),
  ];
  for (const query of ["http", "https", "https:", "https:/", "https://", "http://", "HTTPS://"])
    assert.equal(find(entries, query).length, 2, query);
  assert.deepEqual(
    urls(find(entries, "https://")),
    ["https://other.example/b", "https://news.example/a"],
    "by visits and days",
  );
  for (const query of ["h", "ht", "http", "https", "https:", "https:/", "https://", "https://n"])
    assert.equal(find(entries.slice(0, 1), query).length, 1, query);
  // After it, it is the address that is typed; before a word, it is nothing.
  assert.deepEqual(urls(find(entries, "https://oth")), ["https://other.example/b"]);
  assert.deepEqual(urls(find(entries, "https oth")), ["https://other.example/b"]);
  // Typed as text it is a word like another, that a page that holds it has the better of.
  const text = [
    entry("https://a.example/", "Caching", 9, 0),
    entry("https://b.example/", "HTTP caching", 1, 30),
  ];
  assert.deepEqual(urls(find(text, "http")), ["https://b.example/", "https://a.example/"]);
  assert.deepEqual(find(text, "https://")[0].titleRanges, []);
  assert.deepEqual(
    find(text, "http cach").map((hit) => hit.url),
    ["https://b.example/", "https://a.example/"],
  );
});

test("a word is found as a prefix, at the start of a word, inside one, or as letters in order, in that order of worth", () => {
  const entries = [
    entry("https://zzz.example/aaa", "x", 1),
    entry("https://q.example/s", "the ferry boat", 1),
    entry("https://q.example/a", "bigferry", 1),
    entry("https://q.example/b", "f e r r y", 1),
    entry("https://ferry.example/", "z", 1),
  ];
  assert.deepEqual(urls(find(entries, "ferry")), [
    "https://ferry.example/",
    "https://q.example/s",
    "https://q.example/a",
    "https://q.example/b",
  ]);
});

test("every word has to match, in the host, the path or the title", () => {
  const entries = [
    entry("https://ferries.example/fares", "Ferry fares and tickets"),
    entry("https://ferries.example/timetable", "Ferry timetable"),
    entry("https://hotels.example/", "Island hotels"),
  ];
  assert.deepEqual(urls(find(entries, "ferry fares")), ["https://ferries.example/fares"]);
  assert.deepEqual(urls(find(entries, "fares island")), []);
  assert.deepEqual(urls(find(entries, "hotels timetable")), []);
  assert.deepEqual(urls(find(entries, "example island")), ["https://hotels.example/"]);
});

test("case, accents and the scheme and www of what is typed do not matter", () => {
  const entries = [entry("https://www.ferries.example/Timetable/Büyükada", "Büyükada ferries")];
  for (const query of [
    "BUYUKADA",
    "büyükada",
    "https://ferries.example/time",
    "www.ferries",
    "HTTP://FERRIES",
  ])
    assert.equal(find(entries, query).length, 1, query);
});

test("Persian is matched as it is typed, with or without the half space", () => {
  const entries = [entry("https://ferries.example/fa/jadval", "جدول کشتی‌های بیوک‌آدا")];
  assert.equal(find(entries, "کشتی").length, 1);
  assert.equal(find(entries, "کشتیهای").length, 1);
  assert.equal(find(entries, "بیوک").length, 1);
  assert.equal(find(entries, "كشتي").length, 1);
});

test("the board's cell: fer finds ferries.example, its title and fleet.example/reports", () => {
  const entries = [
    entry("https://ferries.example/timetable/buyukada", "Büyükada ferries"),
    entry("https://fleet.example/reports/2027/03/ferry-fleet-status", "Fleet status report"),
    entry("https://ferrymap.example/routes"),
    entry("https://fleet.example/reports", "Reports"),
    entry("https://other.example/", "Nothing"),
  ];
  const hits = find(entries, "fer");
  assert.equal(hits.length, 4);
  assert.ok(!urls(hits).includes("https://other.example/"));
  const first = hits.find((hit) => hit.url === "https://ferries.example/timetable/buyukada");
  assert.equal(first.where, "ferries.example/timetable/buyukada");
  assert.equal(first.title, "Büyükada ferries");
  assert.deepEqual(first.whereRanges, [[0, 3]]);
  assert.deepEqual(first.titleRanges, [[9, 12]]);
  // Letters in order but apart are each one range.
  const apart = hits.find((hit) => hit.url === "https://fleet.example/reports");
  assert.deepEqual(cut(apart.where, apart.whereRanges), ["f", "e", "r"]);
  assert.deepEqual(apart.whereRanges, [
    [0, 1],
    [2, 3],
    [14, 15],
  ]);
});

test("ranges are offsets into the strings the row draws, even when folding or an astral letter moves them", () => {
  const [hit] = find(
    [entry("https://ferries.example/%F0%9F%9A%A2/ferry", "🚢 İstanbul Ferry")],
    "ferry",
  );
  assert.equal(hit.where, "ferries.example/🚢/ferry");
  assert.deepEqual(cut(hit.title, hit.titleRanges), ["Ferry"]);
  assert.deepEqual(cut(hit.where, hit.whereRanges), ["ferry"]);
  assert.equal(hit.whereRanges[0][0], hit.where.length - 5);
  const [istanbul] = find([entry("https://a.example/", "İstanbul")], "istan");
  assert.deepEqual(cut(istanbul.title, istanbul.titleRanges), ["İstan"]);
});

test("each word is marked where it matches: a word that matches only in the title marks the title", () => {
  const [hit] = find([entry("https://a.example/x", "Island hotels")], "hotels a.ex");
  assert.deepEqual(cut(hit.title, hit.titleRanges), ["hotels"]);
  assert.deepEqual(cut(hit.where, hit.whereRanges), ["a.ex"]);
});

test("a match that is whole in a field is marked there, not as letters scattered through another", () => {
  const [hit] = find([entry("https://example.com/", "Fan table error report")], "fer");
  // "fer" is not in the host: it is only the title's letters in order (f-a-n t-a-b-l-e e-r...), so the title is marked letter by letter.
  assert.equal(hit.whereRanges.length, 0);
  assert.ok(hit.titleRanges.length > 0);
  const [clean] = find([entry("https://ferries.example/", "Fan table error report")], "fer");
  assert.deepEqual(clean.whereRanges, [[0, 3]]);
  assert.deepEqual(
    clean.titleRanges,
    [],
    "the title only has the letters apart, and the address has the word",
  );
});

test("a page seen more often and more lately ranks above one that matches as well and was seen once, long ago", () => {
  const entries = [
    entry("https://a.example/old", "ferry", 1, 60),
    entry("https://a.example/often", "ferry", 20, 1),
    entry("https://a.example/once", "ferry", 1, 1),
  ];
  assert.deepEqual(urls(find(entries, "ferry")), [
    "https://a.example/often",
    "https://a.example/once",
    "https://a.example/old",
  ]);
});

test("the weight of a visit halves every 14 days and grows with the log of the visits", () => {
  // Same text, so the order is the order of log(1 + visits) times 2^(-days / 14): 4 visits at 14 days is 1.609 / 2, which beats 1 visit today
  // (0.693), which beats 7 visits at 28 days (2.079 / 4).
  const entries = [
    entry("https://a.example/seven", "ferry", 7, 28),
    entry("https://a.example/one", "ferry", 1, 0),
    entry("https://a.example/four", "ferry", 4, 14),
  ];
  assert.deepEqual(urls(find(entries, "ferry")), [
    "https://a.example/four",
    "https://a.example/one",
    "https://a.example/seven",
  ]);
});

test("a page from the future, or a tie, still has an order: the later visit, then the address", () => {
  const entries = [
    entry("https://b.example/", "ferry", 1, 3),
    entry("https://a.example/", "ferry", 1, 3),
    entry("https://c.example/", "ferry", 1, -2),
  ];
  assert.deepEqual(urls(find(entries, "ferry")), [
    "https://c.example/",
    "https://a.example/",
    "https://b.example/",
  ]);
});

test("eight rows, the best eight", () => {
  const entries = Array.from({ length: 30 }, (_, i) =>
    entry(`https://s${i}.example/`, "ferry", i + 1),
  );
  const hits = find(entries, "ferry");
  assert.equal(hits.length, 8);
  assert.equal(hits[0].url, "https://s29.example/");
  assert.equal(find(entries, "ferry", 3).length, 3);
});

test("a long query, many words, or odd characters cannot make it slow or throw", () => {
  const entries = [entry("https://a.example/", "ferry")];
  assert.deepEqual(find(entries, "x".repeat(5000)), []);
  assert.doesNotThrow(() => find(entries, "a b c d e f g h i j k l m n o p q r s t u v w x y z"));
  assert.doesNotThrow(() => find(entries, "(((*[\\^$.|?+"));
  assert.doesNotThrow(() => find(entries, "\u0000\ud800 ‮"));
});

test("2,000 entries are searched at typing speed", () => {
  const words = [
    "ferry",
    "fleet",
    "island",
    "hotel",
    "weather",
    "timetable",
    "route",
    "fare",
    "map",
    "report",
  ];
  const entries = Array.from({ length: 2000 }, (_, i) =>
    entry(
      `https://${words[i % 10]}${i}.example/${words[(i * 3) % 10]}/${words[(i * 7) % 10]}-${i}`,
      `${words[i % 10]} ${words[(i * 3) % 10]} ${words[(i * 7) % 10]} page ${i}`,
      (i % 9) + 1,
      i % 40,
    ),
  );
  const queries = [
    "f",
    "fe",
    "fer",
    "ferry",
    "fleet rep",
    "wtr",
    "zzzz",
    "hotel island",
    "tmtbl",
    "example",
  ];
  // The least of five runs: the machine is shared, and one slow run is not the code's.
  let best = Infinity;
  for (let run = 0; run < 5; run++) {
    const from = performance.now();
    for (const query of queries) find(entries, query);
    best = Math.min(best, performance.now() - from);
  }
  assert.ok(best / queries.length < 25, `${(best / queries.length).toFixed(1)} ms a search`);
});

test("within one kind of match a match in the host is above one in the title or the path, however many visits", () => {
  const entries = [
    entry("https://news.example/reports", "Fleet status report", 99, 0),
    entry("https://news.example/fleet-reports", "Reports", 99, 0),
    entry("https://fleet.example/", "Home", 1, 200),
  ];
  // All three are a prefix or the start of a word; the host's prefix first, then by visits among the rest.
  assert.equal(find(entries, "fleet")[0].url, "https://fleet.example/");
  // Start of a word, in the host and in a path.
  const words = [
    entry("https://a.com/example-report", "Report", 99, 0),
    entry("https://www.ferries.example/", "Ferries", 1, 100),
  ];
  assert.deepEqual(urls(find(words, "example")), [
    "https://www.ferries.example/",
    "https://a.com/example-report",
  ]);
  // Inside a word: the host.
  const inside = [
    entry("https://a.example/bigfleet", "x", 99, 0),
    entry("https://bigfleet.example/", "x", 1, 100),
  ];
  assert.deepEqual(urls(find(inside, "fleet")), [
    "https://bigfleet.example/",
    "https://a.example/bigfleet",
  ]);
  // The kind still decides first: a title that starts with the word is above a host that holds it inside another word.
  const kind = [
    entry("https://bigfleet.example/", "x", 99, 0),
    entry("https://a.example/", "Fleet", 1, 100),
  ];
  assert.deepEqual(urls(find(kind, "fleet")), ["https://a.example/", "https://bigfleet.example/"]);
  // With several words, every one in the host.
  const several = [
    entry("https://ferries.example/fares", "Ferry fares", 99, 0),
    entry("https://ferries-fares.example/", "x", 1, 100),
  ];
  assert.deepEqual(urls(find(several, "ferries fares")), [
    "https://ferries-fares.example/",
    "https://ferries.example/fares",
  ]);
  // Letters apart count as a match in the host too: the host's, then the rest.
  const apart = [
    entry("https://a.example/fleet-report", "x", 99, 0),
    entry("https://f-l-e-e-t.example/", "x", 1, 100),
  ];
  assert.deepEqual(urls(find(apart, "flt")), [
    "https://f-l-e-e-t.example/",
    "https://a.example/fleet-report",
  ]);
});
