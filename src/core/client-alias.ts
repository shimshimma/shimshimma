// src/core/client-alias.ts
// Zero-dependency helpers for memorable two-word client aliases (e.g. "fuzzy-ferret")
// so multiple registrations of the same assistant family (e.g. two Gemini chats)
// can be distinguished cleanly and claim delegated work exclusively.

export const KNOWN_CLIENT_FAMILIES = [
  "gemini",
  "claude",
  "quick",
  "chatgpt",
  "meta",
  "muse",
  "amazon",
  "copilot",
  "codex",
  "antigravity",
  "mcp",
] as const;

const KNOWN_FAMILY_SET = new Set<string>(KNOWN_CLIENT_FAMILIES);

const ALIAS_ADJECTIVES = [
  "amber",
  "bold",
  "brisk",
  "bright",
  "breezy",
  "calm",
  "cheerful",
  "clever",
  "cosy",
  "cozy",
  "crisp",
  "dapper",
  "eager",
  "fancy",
  "fluffy",
  "fuzzy",
  "gentle",
  "golden",
  "happy",
  "jaunty",
  "jolly",
  "keen",
  "kind",
  "lively",
  "lucky",
  "mellow",
  "merry",
  "minty",
  "mossy",
  "nimble",
  "peppy",
  "plucky",
  "polite",
  "quiet",
  "rosy",
  "rusty",
  "savvy",
  "silky",
  "snappy",
  "snug",
  "spiffy",
  "spry",
  "sunny",
  "swift",
  "tidy",
  "velvet",
  "witty",
  "zesty",
] as const;

const ALIAS_ANIMALS = [
  "alpaca",
  "badger",
  "beagle",
  "beaver",
  "bobcat",
  "bunny",
  "canary",
  "corgi",
  "crane",
  "dove",
  "duck",
  "falcon",
  "ferret",
  "finch",
  "fox",
  "gecko",
  "gopher",
  "hare",
  "heron",
  "koala",
  "lemur",
  "lynx",
  "marmot",
  "marten",
  "mouse",
  "newt",
  "osprey",
  "otter",
  "owl",
  "panda",
  "parrot",
  "pelican",
  "penguin",
  "plover",
  "pony",
  "puffin",
  "quail",
  "rabbit",
  "raccoon",
  "robin",
  "seal",
  "shrew",
  "sloth",
  "sparrow",
  "squirrel",
  "toucan",
  "turtle",
  "wombat",
] as const;

const ALIAS_RE = /^[a-z0-9]+(?:-[a-z0-9]+){0,3}$/;
const TWO_WORD_SUFFIX_RE = /^([a-z0-9]+-[a-z0-9]+)$/;

function fnv1aHash(seed: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function generateClientAlias(): string {
  const bytes = new Uint32Array(2);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    bytes[0] = Math.floor(Math.random() * 0xffffffff);
    bytes[1] = Math.floor(Math.random() * 0xffffffff);
  }
  const adj = ALIAS_ADJECTIVES[(bytes[0] ?? 0) % ALIAS_ADJECTIVES.length] ?? "fuzzy";
  const animal = ALIAS_ANIMALS[(bytes[1] ?? 0) % ALIAS_ANIMALS.length] ?? "ferret";
  return `${adj}-${animal}`;
}

export function deriveDeterministicAlias(seed: string): string {
  const clean = seed.trim() || "client";
  const h1 = fnv1aHash(`adj:${clean}`);
  const h2 = fnv1aHash(`ani:${clean}`);
  const adj = ALIAS_ADJECTIVES[h1 % ALIAS_ADJECTIVES.length] ?? "fuzzy";
  const animal = ALIAS_ANIMALS[h2 % ALIAS_ANIMALS.length] ?? "ferret";
  return `${adj}-${animal}`;
}

export function normalizeClientAlias(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (clean.length < 2 || clean.length > 48) return null;
  if (!ALIAS_RE.test(clean)) return null;
  return clean;
}

export function formatClientAlias(alias: string): string {
  return alias
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}

export function buildAliasedClientId(family: string, alias: string): string {
  const cleanFamily = family
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const cleanAlias = normalizeClientAlias(alias);
  if (!cleanFamily) return cleanAlias ?? "mcp";
  if (!cleanAlias) return cleanFamily;
  if (cleanFamily === cleanAlias || cleanFamily.endsWith(`-${cleanAlias}`)) {
    return cleanFamily.slice(0, 64);
  }
  return `${cleanFamily}-${cleanAlias}`.slice(0, 64);
}

export function parseAliasedClientId(clientId: string): {
  family: string;
  alias: string | null;
  aliasLabel: string | null;
} {
  const clean = clientId.trim().toLowerCase();
  if (!clean) {
    return { family: "", alias: null, aliasLabel: null };
  }
  const dashIdx = clean.indexOf("-");
  if (dashIdx > 0) {
    const prefix = clean.slice(0, dashIdx);
    const rest = clean.slice(dashIdx + 1);
    if (KNOWN_FAMILY_SET.has(prefix) && TWO_WORD_SUFFIX_RE.test(rest)) {
      return {
        family: prefix,
        alias: rest,
        aliasLabel: formatClientAlias(rest),
      };
    }
  }
  return { family: clean, alias: null, aliasLabel: null };
}
