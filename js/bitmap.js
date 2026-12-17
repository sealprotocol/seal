// The Bitmap district picture. One orange square for each transaction.
// The side is ceil(log10(sats)) - 5, and at least 1. The squares pack in block order.
// Fill is #F7931A on the site black.

export function logTxSize(sats) {
  const clamped = Math.max(1, Number(sats) || 1);
  return Math.max(1, Math.ceil(Math.log10(clamped)) - 5);
}

class MondrianLayout {
  constructor(txSizes) {
    this.width = 0;
    this.height = 0;
    this.rowOffset = 0;
    this.rows = [];
    this.slots = [];
    let blockWeight = 0;
    for (const size of txSizes) blockWeight += size * size;
    this.length = Math.ceil(Math.sqrt(blockWeight));
    for (const size of txSizes) this.place(size);
  }

  getRow(position) {
    if (position.y - this.rowOffset < this.rows.length) return this.rows[position.y - this.rowOffset];
    return null;
  }

  getSlot(position) {
    const row = this.getRow(position);
    if (row && row.map.has(position.x)) return row.map.get(position.x);
    return null;
  }

  addRow() {
    const row = { y: this.rows.length + this.rowOffset, slots: [], map: new Map(), max: 0 };
    this.rows.push(row);
    return row;
  }

  addSlot(slot) {
    if (slot.size <= 0) return null;
    const existing = this.getSlot(slot.position);
    if (existing) {
      existing.size = Math.max(existing.size, slot.size);
      return existing;
    }
    const row = this.getRow(slot.position);
    if (!row) return null;
    const insertAt = row.slots.findIndex((item) => item.position.x > slot.position.x);
    if (insertAt === -1) row.slots.push(slot);
    else row.slots.splice(insertAt, 0, slot);
    row.map.set(slot.position.x, slot);
    return slot;
  }

  removeSlot(slot) {
    const row = this.getRow(slot.position);
    if (!row) return;
    row.map.delete(slot.position.x);
    const index = row.slots.findIndex((item) => item.position.x === slot.position.x);
    if (index !== -1) row.slots.splice(index, 1);
  }

  fillSlot(slot, squareWidth) {
    const square = {
      left: slot.position.x,
      right: slot.position.x + squareWidth,
      bottom: slot.position.y,
      top: slot.position.y + squareWidth,
    };
    this.removeSlot(slot);
    for (let rowIndex = slot.position.y; rowIndex < square.top; rowIndex += 1) {
      const row = this.getRow({ x: slot.position.x, y: rowIndex });
      if (row) {
        const collisions = [];
        let maxExcess = 0;
        for (const testSlot of row.slots) {
          if (!(testSlot.position.x + testSlot.size < square.left || testSlot.position.x >= square.right)) {
            collisions.push(testSlot);
            const excess = Math.max(0, testSlot.position.x + testSlot.size - (slot.position.x + slot.size));
            maxExcess = Math.max(maxExcess, excess);
          }
        }
        if (square.right < this.length && !row.map.has(square.right)) {
          this.addSlot({ position: { x: square.right, y: rowIndex }, size: slot.size - squareWidth + maxExcess });
        }
        for (const collision of collisions) {
          collision.size = slot.position.x - collision.position.x;
          if (collision.size === 0) this.removeSlot(collision);
        }
      } else {
        this.addRow();
        if (slot.position.x > 0) this.addSlot({ position: { x: 0, y: rowIndex }, size: slot.position.x });
        if (square.right < this.length) {
          this.addSlot({ position: { x: square.right, y: rowIndex }, size: this.length - square.right });
        }
      }
    }
    for (let rowIndex = Math.max(0, slot.position.y - squareWidth); rowIndex < slot.position.y; rowIndex += 1) {
      const row = this.getRow({ x: slot.position.x, y: rowIndex });
      if (!row) continue;
      for (const testSlot of row.slots) {
        if (testSlot.position.x < slot.position.x + squareWidth
          && testSlot.position.x + testSlot.size > slot.position.x
          && testSlot.position.y + testSlot.size >= slot.position.y) {
          const oldSlotWidth = testSlot.size;
          testSlot.size = slot.position.y - testSlot.position.y;
          const remaining = {
            x: testSlot.position.x + testSlot.size,
            y: testSlot.position.y,
            width: oldSlotWidth - testSlot.size,
            height: testSlot.size,
          };
          while (remaining.width > 0 && remaining.height > 0) {
            if (remaining.width <= remaining.height) {
              this.addSlot({ position: { x: remaining.x, y: remaining.y }, size: remaining.width });
              remaining.y += remaining.width;
              remaining.height -= remaining.width;
            } else {
              this.addSlot({ position: { x: remaining.x, y: remaining.y }, size: remaining.height });
              remaining.x += remaining.height;
              remaining.width -= remaining.height;
            }
          }
        }
      }
    }
    return { position: slot.position, size: squareWidth };
  }

  place(size) {
    let squareSlot = null;
    for (const row of this.rows) {
      for (const slot of row.slots) {
        if (slot.size >= size) {
          squareSlot = this.fillSlot(slot, size);
          break;
        }
      }
      if (squareSlot) break;
    }
    if (!squareSlot) {
      const row = this.addRow();
      const slot = this.addSlot({ position: { x: 0, y: row.y }, size: this.length });
      squareSlot = this.fillSlot(slot, size);
    }
    if (squareSlot.position.x + squareSlot.size > this.width) this.width = squareSlot.position.x + squareSlot.size;
    if (squareSlot.position.y + squareSlot.size > this.height) this.height = squareSlot.position.y + squareSlot.size;
    this.slots.push(squareSlot);
    return squareSlot;
  }
}

export function bitmapSvg(satTotals) {
  const sizes = (satTotals || []).map(logTxSize);
  if (!sizes.length) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>`;
  }
  const layout = new MondrianLayout(sizes);
  const padd = 0.5;
  let d = "";
  let maxRight = 0;
  let maxBottom = 0;
  for (const slot of layout.slots) {
    const x = slot.position.x;
    const y = slot.position.y;
    const size = slot.size - padd;
    d += `M${x} ${y}H${x + size}V${y + size}H${x}Z`;
    if (x + size > maxRight) maxRight = x + size;
    if (y + size > maxBottom) maxBottom = y + size;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${maxRight} ${maxBottom}"><path d="${d}" fill="#F7931A"/></svg>`;
}

// Layout properties for the bitmap form filters (Grid, Mosaic, Tower, Wide,
// Sparse, Dense). Derived from the same Mondrian packing as the picture.
export function bitmapLayout(satTotals) {
  const sizes = (satTotals || []).map(logTxSize);
  if (!sizes.length) return null;
  const layout = new MondrianLayout(sizes);
  const count = sizes.length;
  const total = sizes.reduce((a, b) => a + b, 0);
  const max = Math.max(...sizes);
  const min = Math.min(...sizes);
  return {
    count,
    width: layout.width,
    height: layout.height,
    slots: layout.slots.length,
    avg: total / count,
    max,
    min,
  };
}
