// Words for board names (amber-heron-drift) and painter names (Heron).

export const ADJECTIVES = [
  "amber", "ashen", "brisk", "calm", "cedar", "clear", "cobalt", "coral", "dewy", "dusky",
  "early", "fern", "foggy", "gentle", "golden", "hazel", "hushed", "idle", "indigo", "ivory",
  "jade", "late", "lilac", "lucky", "maple", "mellow", "misty", "mossy", "night", "ochre",
  "olive", "pale", "plum", "quiet", "rainy", "rosy", "russet", "sage", "salty", "sandy",
  "silver", "slow", "smoky", "soft", "sunny", "tawny", "teal", "tidal", "velvet", "warm",
  "wild", "windy", "woolly", "young",
];

export const CREATURES = [
  "badger", "beetle", "bramble", "clover", "crane", "cricket", "dove", "egret", "falcon", "fennel",
  "finch", "fox", "gecko", "hare", "hazel", "heron", "ibis", "iris", "jay", "kestrel",
  "lark", "lichen", "linden", "lynx", "marten", "minnow", "moss", "moth", "newt", "otter",
  "owl", "pebble", "petrel", "plover", "poppy", "quail", "raven", "reed", "robin", "rowan",
  "sedge", "shrew", "sparrow", "stoat", "swift", "tansy", "teasel", "thrush", "trout", "vole",
  "willow", "wren", "yarrow",
];

export const DRIFTS = [
  "bloom", "breeze", "brook", "dapple", "dawn", "drift", "dusk", "eddy", "ember", "field",
  "flood", "glade", "glaze", "grove", "haze", "hollow", "isle", "marsh", "meadow", "mist",
  "pond", "pool", "puddle", "rain", "ripple", "shore", "shower", "spring", "stream", "tide",
  "wash", "wave",
];

const pick = <T>(list: T[], rnd: () => number): T => list[Math.floor(rnd() * list.length)];

/** A fresh board name like "amber-heron-drift". */
export function randomSlug(rnd: () => number = Math.random): string {
  return `${pick(ADJECTIVES, rnd)}-${pick(CREATURES, rnd)}-${pick(DRIFTS, rnd)}`;
}

/** A painter's name like "Heron", unique among the names given. */
export function randomName(taken: Set<string>, rnd: () => number = Math.random): string {
  for (let i = 0; i < 40; i++) {
    const n = pick(CREATURES, rnd);
    const name = n[0].toUpperCase() + n.slice(1);
    if (!taken.has(name)) return name;
  }
  for (let i = 2; ; i++) {
    const name = `${pick(CREATURES, rnd)}${i}`.replace(/^./, (c) => c.toUpperCase());
    if (!taken.has(name)) return name;
  }
}
