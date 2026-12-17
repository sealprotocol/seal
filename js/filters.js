// Shared filter logic for seals and bitmaps: numeric patterns, shape reading,
// and the era rings. Used by the home page and the market page.

import { figureBits } from "./glyph.js?v=11";

export function rings(height) {
  return Math.max(1, 5 - Math.floor(Number(height) / 210000));
}

export function isSquare(n) {
  if (!Number.isInteger(n) || n < 0) return false;
  const r = Math.round(Math.sqrt(n));
  return r * r === n;
}
export function isPowerOf(n, base) {
  if (!Number.isInteger(n) || n < 1) return false;
  while (n % base === 0) n /= base;
  return n === 1;
}
export function isFibonacci(n) {
  if (!Number.isInteger(n) || n < 0) return false;
  return isSquare(5 * n * n + 4) || isSquare(5 * n * n - 4);
}
export function isPrime(n) {
  if (!Number.isInteger(n) || n < 2) return false;
  if (n % 2 === 0) return n === 2;
  for (let i = 3; i * i <= n; i += 2) if (n % i === 0) return false;
  return true;
}
export function isSequence(n) {
  const s = String(n);
  if (s.length < 3) return false;
  const d = s.split("").map(Number);
  let up = true;
  let down = true;
  for (let i = 1; i < d.length; i++) {
    if (d[i] !== (d[i - 1] + 1) % 10) up = false;
    if (d[i] !== (d[i - 1] + 9) % 10) down = false;
  }
  return up || down;
}
export function isPattern(n) {
  const s = String(n);
  if (s.length < 4) return false;
  for (let k = 1; k <= s.length / 2; k++) {
    if (s.length % k !== 0) continue;
    if (s.slice(0, k).repeat(s.length / k) === s) return true;
  }
  return false;
}

export const PERFECT_NUMBERS = new Set([6, 28, 496, 8128]);
export const CONSTANT_HEIGHTS = new Set([112358, 141421, 161803, 173205, 223606, 271828, 628318]);
export const CURIOSITY_HEIGHTS = new Set([42, 2020, 2024, 2048, 980465]);

export const SPECIAL_FILTERS = [
  { key: "repdigit", label: "Repdigit", example: "555, 9999", test: (n) => /^(\d)\1+$/.test(String(n)) },
  { key: "palindrome", label: "Palindrome", example: "123321, 100001", test: (n) => { const s = String(n); return s.length > 1 && s === s.split("").reverse().join(""); } },
  { key: "sequence", label: "Sequence", example: "123, 987, 78901", test: isSequence },
  { key: "pattern", label: "Pattern", example: "101010, 123123", test: isPattern },
  { key: "round", label: "Round", example: "800000, 810000", test: (n) => n > 0 && n % 10000 === 0 },
  { key: "square", label: "Square", example: "250000, 640000", test: isSquare },
  { key: "power2", label: "Power of 2", example: "524288", test: (n) => n > 1 && isPowerOf(n, 2) },
  { key: "fibonacci", label: "Fibonacci", example: "832040", test: isFibonacci },
  { key: "prime", label: "Prime", example: "7919, 104729", test: isPrime },
  { key: "perfect", label: "Perfect number", example: "8128", test: (n) => PERFECT_NUMBERS.has(n) },
  { key: "constant", label: "Constant", example: "112358, 271828", test: (n) => CONSTANT_HEIGHTS.has(n) },
  { key: "curiosity", label: "Curiosity", example: "42, 980465", test: (n) => CURIOSITY_HEIGHTS.has(n) },
];
export const SPECIAL_BY_KEY = new Map(SPECIAL_FILTERS.map((f) => [f.key, f]));

export function specialTest(key, height) {
  const def = SPECIAL_BY_KEY.get(key);
  return def ? def.test(Number(height)) : true;
}

// Shape filters: the picture is a 9x9 bitmap (left half from the block hash,
// mirrored). These predicates read the shape, not the height.
export function makeGrid(fn) {
  return Array.from({ length: 9 }, (_, y) => Array.from({ length: 9 }, (_, x) => (fn(x, y) ? 1 : 0)));
}

export const SHAPE_FILTERS = [
  { key: "void", group: "Density", label: "Void", hint: "empty tablet", test: (s) => s.visual === 0 },
  { key: "ember", group: "Density", label: "Ember", hint: "very few lit cells", test: (s) => s.visual > 0 && s.visual <= 25 },
  { key: "rune", group: "Density", label: "Rune", hint: "sparse marks", test: (s) => s.visual > 25 && s.visual <= 30 },
  { key: "relic", group: "Density", label: "Relic", hint: "dense artifact", test: (s) => s.visual >= 51 && s.visual < 56 },
  { key: "idol", group: "Density", label: "Idol", hint: "heavy idol", test: (s) => s.visual >= 56 && s.visual < 81 },
  { key: "monolith", group: "Density", label: "Monolith", hint: "solid block", test: (s) => s.visual === 81 },
  { key: "sigil", group: "Topology", label: "Sigil", hint: "one connected body", test: (s) => s.visual > 0 && s.components === 1 },
  { key: "twin", group: "Topology", label: "Twin", hint: "two pieces", test: (s) => s.components === 2 },
  { key: "constellation", group: "Topology", label: "Constellation", hint: "many fragments", test: (s) => s.components >= 15 },
  { key: "ingot", group: "Topology", label: "Ingot", hint: "no holes", test: (s) => s.visual > 0 && s.holes === 0 },
  { key: "honeycomb", group: "Topology", label: "Honeycomb", hint: "many holes", test: (s) => s.holes >= 8 && s.holes < 10 },
  { key: "sponge", group: "Topology", label: "Sponge", hint: "very porous", test: (s) => s.holes >= 10 },
  { key: "ledger", group: "Structure", label: "Ledger", hint: "a full row", test: (s) => s.fullRows === 1 },
  { key: "ladder", group: "Structure", label: "Ladder", hint: "two or more full rows", test: (s) => s.fullRows >= 2 },
  { key: "pillar", group: "Structure", label: "Pillar", hint: "a full column", test: (s) => s.fullCols >= 1 && !s.centerBar },
  { key: "spine", group: "Structure", label: "Spine", hint: "full center column", test: (s) => s.centerBar },
  { key: "eye", group: "Structure", label: "Eye", hint: "center lit", test: (s) => s.center },
  { key: "saltire", group: "Structure", label: "Saltire", hint: "both diagonals", test: (s) => s.xshape },
  { key: "ankh", group: "Structure", label: "Ankh", hint: "full cross", test: (s) => s.cross },
  { key: "portal", group: "Structure", label: "Portal", hint: "full border", test: (s) => s.frame },
  { key: "kaleidoscope", group: "Symmetry", label: "Kaleidoscope", hint: "top-bottom mirror", test: (s) => s.mirrored },
  { key: "wedge", group: "Symmetry", label: "Wedge", hint: "diagonal mirror", test: (s) => s.diagonal },
  { key: "rosette", group: "Symmetry", label: "Rosette", hint: "full symmetry", test: (s) => s.mirrored && s.diagonal },
];
export const SHAPE_BY_KEY = new Map(SHAPE_FILTERS.map((f) => [f.key, f]));

// Canonical icons for filters that currently match nothing (rare shapes).
export const CANONICAL_SHAPES = {
  void: makeGrid(() => 0),
  monolith: makeGrid(() => 1),
  ember: makeGrid((x, y) => (x === 4 && y === 4) || (x === 2 && y === 3) || (x === 6 && y === 5)),
  rune: makeGrid((x, y) => (x === 4 && y % 2 === 0) || (x === 2 && y === 4) || (x === 6 && y === 4)),
  relic: makeGrid((x, y) => !(x === 0 && y === 0) && !(x === 8 && y === 8) && !(x === 4 && y === 4)),
  idol: makeGrid((x, y) => !(x === 4 && y === 4)),
  sigil: makeGrid((x, y) => x >= 2 && x <= 6 && y >= 2 && y <= 6),
  twin: makeGrid((x, y) => (x >= 1 && x <= 3 && y >= 1 && y <= 3) || (x >= 5 && x <= 7 && y >= 5 && y <= 7)),
  constellation: makeGrid((x, y) => (x * 3 + y * 5) % 7 === 0),
  ingot: makeGrid((x, y) => x >= 2 && x <= 6 && y >= 2 && y <= 6),
  honeycomb: makeGrid((x, y) => (x % 2 === 0 || y % 2 === 0) && !(x === 4 && y === 4)),
  sponge: makeGrid((x, y) => (x + y) % 3 !== 0),
  ledger: makeGrid((x, y) => y === 4),
  ladder: makeGrid((x, y) => y === 3 || y === 5),
  pillar: makeGrid((x, y) => x === 1 || x === 7),
  spine: makeGrid((x, y) => x === 4),
  eye: makeGrid((x, y) => x === 4 && y === 4),
  saltire: makeGrid((x, y) => x === y || x === 8 - y),
  ankh: makeGrid((x, y) => x === 4 || y === 4),
  portal: makeGrid((x, y) => x === 0 || x === 8 || y === 0 || y === 8),
  kaleidoscope: makeGrid((x, y) => (y <= 4 ? (x + y) % 2 === 0 : (x + (8 - y)) % 2 === 0)),
  wedge: makeGrid((x, y) => x === y || x === 8 - y || (x < y && x < 8 - y)),
  rosette: makeGrid((x, y) => x === 4 || y === 4 || x === y || x === 8 - y),
};

const shapeCache = new Map();

export function shapeOf(hash) {
  if (!hash || typeof hash !== "string") return null;
  const cached = shapeCache.get(hash);
  if (cached) return cached;
  const bits = figureBits(hash);
  while (bits.length < 45) bits.push(0);
  const grid = Array.from({ length: 9 }, (_, y) => Array.from({ length: 9 }, (_, x) => bits[y * 5 + Math.min(x, 8 - x)]));
  const visual = grid.reduce((sum, row) => sum + row.reduce((a, b) => a + b, 0), 0);
  const seen = Array.from({ length: 9 }, () => Array(9).fill(false));
  let components = 0;
  for (let y = 0; y < 9; y += 1) {
    for (let x = 0; x < 9; x += 1) {
      if (seen[y][x] || !grid[y][x]) continue;
      components += 1;
      const stack = [[x, y]];
      seen[y][x] = true;
      while (stack.length) {
        const [cx, cy] = stack.pop();
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= 9 || ny >= 9) continue;
          if (seen[ny][nx] || !grid[ny][nx]) continue;
          seen[ny][nx] = true;
          stack.push([nx, ny]);
        }
      }
    }
  }
  const seenEmpty = Array.from({ length: 9 }, () => Array(9).fill(false));
  let holes = 0;
  for (let y = 0; y < 9; y += 1) {
    for (let x = 0; x < 9; x += 1) {
      if (seenEmpty[y][x] || grid[y][x]) continue;
      let touches = false;
      const stack = [[x, y]];
      seenEmpty[y][x] = true;
      while (stack.length) {
        const [cx, cy] = stack.pop();
        if (cx === 0 || cy === 0 || cx === 8 || cy === 8) touches = true;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= 9 || ny >= 9) continue;
          if (seenEmpty[ny][nx] || grid[ny][nx]) continue;
          seenEmpty[ny][nx] = true;
          stack.push([nx, ny]);
        }
      }
      if (!touches) holes += 1;
    }
  }
  let fullRows = 0;
  let fullCols = 0;
  for (let y = 0; y < 9; y += 1) if (grid[y].every((v) => v === 1)) fullRows += 1;
  for (let x = 0; x < 9; x += 1) if (grid.every((row) => row[x] === 1)) fullCols += 1;
  const center = grid[4][4] === 1;
  const centerBar = grid.every((row) => row[4] === 1);
  let mirrored = true;
  let diagonal = true;
  for (let y = 0; y < 9; y += 1) {
    for (let x = 0; x < 9; x += 1) {
      if (grid[y][x] !== grid[8 - y][x]) mirrored = false;
      if (grid[y][x] !== grid[x][y]) diagonal = false;
    }
  }
  const cross = grid[4].every((v) => v === 1) && grid.every((row) => row[4] === 1);
  let frame = true;
  let xshape = true;
  for (let i = 0; i < 9; i += 1) {
    if (!grid[0][i] || !grid[8][i] || !grid[i][0] || !grid[i][8]) frame = false;
    if (!grid[i][i] || !grid[i][8 - i]) xshape = false;
  }
  const shape = { grid, visual, components, holes, fullRows, fullCols, center, centerBar, mirrored, diagonal, cross, frame, xshape };
  shapeCache.set(hash, shape);
  return shape;
}

export function shapeTest(key, item) {
  const def = SHAPE_BY_KEY.get(key);
  if (!def) return true;
  const shape = shapeOf(item?.block?.id);
  return shape ? def.test(shape) : false;
}

export function shapeMatches(def, items) {
  return items.filter((item) => {
    const shape = shapeOf(item.block?.id);
    return shape && def.test(shape);
  });
}

export function shapeIcon(grid, px = 34) {
  let cells = "";
  for (let y = 0; y < 9; y += 1) {
    for (let x = 0; x < 9; x += 1) {
      if (grid[y][x]) cells += `<rect x="${x}" y="${y}" width="1" height="1"/>`;
    }
  }
  return `<svg class="shape-svg" viewBox="0 0 9 9" width="${px}" height="${px}" aria-hidden="true"><rect class="shape-bg" width="9" height="9"/><g class="shape-cells">${cells}</g></svg>`;
}

// A single reading per seal: the most salient shape feature, rarest first.
export const SHAPE_READING_ORDER = ["void", "monolith", "spine", "saltire", "ankh", "portal", "kaleidoscope", "wedge", "sigil", "sponge", "idol", "ember", "twin", "pillar", "ladder", "honeycomb", "rune", "relic", "constellation", "ingot", "ledger", "eye"];

export function shapeName(shape) {
  if (!shape) return null;
  for (const key of SHAPE_READING_ORDER) {
    const def = SHAPE_BY_KEY.get(key);
    if (def && def.test(shape)) return def;
  }
  return null;
}

export function shapeReading(shape, items) {
  const def = shapeName(shape);
  const total = items.length;
  let count = 0;
  for (const item of items) {
    const other = shapeOf(item.block?.id);
    if (!other) continue;
    if ((shapeName(other)?.key || null) === (def?.key || null)) count += 1;
  }
  return { def, count, total };
}

export function specialLabel(key) {
  if (key.startsWith("shape:")) {
    const def = SHAPE_BY_KEY.get(key.slice(6));
    return def ? def.label : "Shape";
  }
  const def = SPECIAL_BY_KEY.get(key);
  return def ? def.label : "Special";
}
