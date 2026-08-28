import assert from "node:assert/strict";
import test from "node:test";
import {
  adaptiveScreenSectors,
  changedScreenTiles,
  screenSectorsMatchTiles,
  splitScreenSector,
} from "./screenFrameAttention.ts";

function sample(pixels, value = 0) {
  const result = new Uint8ClampedArray(pixels * 4);
  for (let index = 0; index < result.length; index += 4) {
    result[index] = value;
    result[index + 1] = value;
    result[index + 2] = value;
    result[index + 3] = 255;
  }
  return result;
}

test("screen changes suppress noise and localize visible edits", () => {
  const previous = sample(16, 40);
  const unchanged = previous.slice();
  const noise = previous.slice();
  noise[0] += 11;
  noise[5] += 11;
  const grid = {
    sampleWidth: 4,
    sampleHeight: 4,
    tileColumns: 2,
    tileRows: 2,
  };

  assert.deepEqual(changedScreenTiles(previous, unchanged, grid), []);
  assert.deepEqual(changedScreenTiles(previous, noise, grid), []);

  const noticeable = previous.slice();
  noticeable[0] += 12;
  noticeable[4] += 12;
  assert.deepEqual(changedScreenTiles(previous, noticeable, grid), [0]);

  const strong = previous.slice();
  strong[(3 * 4 + 3) * 4] += 48;
  assert.deepEqual(changedScreenTiles(previous, strong, grid), [3]);
  assert.deepEqual(changedScreenTiles(null, strong, grid), [0, 1, 2, 3]);
});

test("changed tiles spawn exact adaptive sectors with stable spatial IDs", () => {
  const selected = [0, 1, 4, 5, 15];
  const sectors = adaptiveScreenSectors(selected, 4, 4);
  assert.deepEqual(
    sectors.map(({ column, columnSpan, row, rowSpan }) => ({
      column,
      columnSpan,
      row,
      rowSpan,
    })),
    [
      { column: 0, columnSpan: 2, row: 0, rowSpan: 2 },
      { column: 3, columnSpan: 1, row: 3, rowSpan: 1 },
    ],
  );
  assert.deepEqual(
    sectors.map((sector) => sector.segmentId),
    adaptiveScreenSectors(selected, 4, 4).map((sector) => sector.segmentId),
  );
  assert.equal(screenSectorsMatchTiles(sectors, selected, 4, 4), true);
  assert.equal(screenSectorsMatchTiles(sectors, [0, 1, 4], 4, 4), false);
  assert.deepEqual(adaptiveScreenSectors([], 4, 4), []);
});

test("a complete generation and its packet splits cover every cell once", () => {
  const allTiles = Array.from({ length: 15 }, (_, tile) => tile);
  const sectors = adaptiveScreenSectors(allTiles, 5, 3);

  assert.deepEqual(
    sectors.map(({ column, columnSpan, row, rowSpan }) => ({
      column,
      columnSpan,
      row,
      rowSpan,
    })),
    [{ column: 0, columnSpan: 5, row: 0, rowSpan: 3 }],
  );
  assert.equal(screenSectorsMatchTiles(sectors, allTiles, 5, 3), true);
  const split = splitScreenSector(sectors[0]);
  assert.deepEqual(
    split.map(({ column, columnSpan, row, rowSpan }) => ({
      column,
      columnSpan,
      row,
      rowSpan,
    })),
    [
      { column: 0, columnSpan: 2, row: 0, rowSpan: 3 },
      { column: 2, columnSpan: 3, row: 0, rowSpan: 3 },
    ],
  );
  assert.equal(screenSectorsMatchTiles(split, allTiles, 5, 3), true);
  assert.deepEqual(splitScreenSector(adaptiveScreenSectors([0], 1, 1)[0]), []);
  assert.equal(
    screenSectorsMatchTiles([...sectors, sectors[0]], allTiles, 5, 3),
    false,
  );
});
