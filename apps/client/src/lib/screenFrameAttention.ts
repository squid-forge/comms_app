const CHANNELS_PER_PIXEL = 4;
const NOTICEABLE_CHANNEL_DELTA = 12;
const STRONG_CHANNEL_DELTA = 48;
const NOTICEABLE_PIXEL_RATIO = 0.001;

interface ScreenTileGrid {
  sampleWidth: number;
  sampleHeight: number;
  tileColumns: number;
  tileRows: number;
}

/**
 * Return only screen tiles containing a visible change. Comparing against the
 * last published sample lets tiny edits accumulate instead of disappearing as
 * per-frame noise.
 */
export function changedScreenTiles(
  previous: Uint8ClampedArray | null,
  current: Uint8ClampedArray,
  grid: ScreenTileGrid,
): number[] {
  const { sampleWidth, sampleHeight, tileColumns, tileRows } = grid;
  const samplePixels = sampleWidth * sampleHeight;
  const tileCount = tileColumns * tileRows;
  if (
    !Number.isInteger(sampleWidth) ||
    !Number.isInteger(sampleHeight) ||
    !Number.isInteger(tileColumns) ||
    !Number.isInteger(tileRows) ||
    sampleWidth < 1 ||
    sampleHeight < 1 ||
    tileColumns < 1 ||
    tileRows < 1 ||
    current.length !== samplePixels * CHANNELS_PER_PIXEL
  ) {
    return [];
  }
  if (!previous || previous.length !== current.length) {
    return Array.from({ length: tileCount }, (_, index) => index);
  }

  const noticeable = new Uint16Array(tileCount);
  const changed = new Uint8Array(tileCount);
  const samplesPerTile = Math.max(
    1,
    Math.ceil(samplePixels / Math.max(1, tileCount)),
  );
  const noticeableThreshold = Math.max(
    2,
    Math.ceil(samplesPerTile * NOTICEABLE_PIXEL_RATIO),
  );
  for (let y = 0; y < sampleHeight; y += 1) {
    const tileRow = Math.min(
      tileRows - 1,
      Math.floor((y * tileRows) / sampleHeight),
    );
    for (let x = 0; x < sampleWidth; x += 1) {
      const pixel = (y * sampleWidth + x) * CHANNELS_PER_PIXEL;
      const red = Math.abs((current[pixel] ?? 0) - (previous[pixel] ?? 0));
      const green = Math.abs(
        (current[pixel + 1] ?? 0) - (previous[pixel + 1] ?? 0),
      );
      const blue = Math.abs(
        (current[pixel + 2] ?? 0) - (previous[pixel + 2] ?? 0),
      );
      const delta = Math.max(red, green, blue);
      if (delta < NOTICEABLE_CHANNEL_DELTA) continue;
      const tileColumn = Math.min(
        tileColumns - 1,
        Math.floor((x * tileColumns) / sampleWidth),
      );
      const tile = tileRow * tileColumns + tileColumn;
      if (delta >= STRONG_CHANNEL_DELTA) {
        changed[tile] = 1;
      } else {
        const count = (noticeable[tile] ?? 0) + 1;
        noticeable[tile] = count;
        if (count >= noticeableThreshold) changed[tile] = 1;
      }
    }
  }
  const result: number[] = [];
  for (let index = 0; index < tileCount; index += 1) {
    if (changed[index]) result.push(index);
  }
  return result;
}

export interface ScreenTileSector {
  column: number;
  columnSpan: number;
  row: number;
  rowSpan: number;
  segmentId: number;
}

/**
 * Recursively partition the tile grid until every emitted sector contains
 * selected cells only. Dense movement stays in a larger sector while isolated
 * movement spawns smaller leaves. IDs describe spatial bounds, so a sector
 * keeps the same identity until the selected geometry itself changes.
 */
export function adaptiveScreenSectors(
  tiles: readonly number[],
  tileColumns: number,
  tileRows: number,
): ScreenTileSector[] {
  if (
    !Number.isInteger(tileColumns) ||
    !Number.isInteger(tileRows) ||
    tileColumns < 1 ||
    tileRows < 1 ||
    tileColumns > 0xff ||
    tileRows > 0xff
  ) {
    return [];
  }
  const tileCount = tileColumns * tileRows;
  const changed = new Uint8Array(tileCount);
  for (const tile of tiles) {
    if (Number.isInteger(tile) && tile >= 0 && tile < tileCount) {
      changed[tile] = 1;
    }
  }

  // An integral image makes each recursive rectangle count constant-time.
  // Sparse and dense movement therefore cost O(grid cells + emitted nodes)
  // instead of rescanning the same pixels at every recursion depth.
  const stride = tileColumns + 1;
  const selectedCounts = new Uint32Array(stride * (tileRows + 1));
  for (let row = 1; row <= tileRows; row += 1) {
    let rowCount = 0;
    for (let column = 1; column <= tileColumns; column += 1) {
      rowCount += changed[(row - 1) * tileColumns + column - 1] ?? 0;
      selectedCounts[row * stride + column] =
        (selectedCounts[(row - 1) * stride + column] ?? 0) + rowCount;
    }
  }
  const selectedIn = (sector: ScreenTileSector): number => {
    const right = sector.column + sector.columnSpan;
    const bottom = sector.row + sector.rowSpan;
    return (
      (selectedCounts[bottom * stride + right] ?? 0) -
      (selectedCounts[sector.row * stride + right] ?? 0) -
      (selectedCounts[bottom * stride + sector.column] ?? 0) +
      (selectedCounts[sector.row * stride + sector.column] ?? 0)
    );
  };

  const sectors: ScreenTileSector[] = [];
  const visit = (sector: ScreenTileSector) => {
    const changedCount = selectedIn(sector);
    if (changedCount === 0) return;
    if (changedCount === sector.columnSpan * sector.rowSpan) {
      sectors.push(sector);
      return;
    }
    for (const child of splitScreenSector(sector)) visit(child);
  };
  visit(screenSector(0, 0, tileColumns, tileRows));
  return sectors;
}

function screenSectorId(
  column: number,
  row: number,
  columnSpan: number,
  rowSpan: number,
): number {
  return (
    (((column & 0xff) << 24) |
      ((row & 0xff) << 16) |
      ((columnSpan & 0xff) << 8) |
      (rowSpan & 0xff)) >>>
    0
  );
}

function screenSector(
  column: number,
  row: number,
  columnSpan: number,
  rowSpan: number,
): ScreenTileSector {
  return {
    column,
    columnSpan,
    row,
    rowSpan,
    segmentId: screenSectorId(column, row, columnSpan, rowSpan),
  };
}

/** Split a complete spatial sector along its longest axis. */
export function splitScreenSector(
  sector: ScreenTileSector,
): ScreenTileSector[] {
  if (sector.columnSpan >= sector.rowSpan && sector.columnSpan > 1) {
    const leftSpan = Math.floor(sector.columnSpan / 2);
    return [
      screenSector(sector.column, sector.row, leftSpan, sector.rowSpan),
      screenSector(
        sector.column + leftSpan,
        sector.row,
        sector.columnSpan - leftSpan,
        sector.rowSpan,
      ),
    ];
  }
  if (sector.rowSpan > 1) {
    const topSpan = Math.floor(sector.rowSpan / 2);
    return [
      screenSector(sector.column, sector.row, sector.columnSpan, topSpan),
      screenSector(
        sector.column,
        sector.row + topSpan,
        sector.columnSpan,
        sector.rowSpan - topSpan,
      ),
    ];
  }
  return [];
}

/**
 * Prove that the adaptive sectors cover every selected grid cell exactly once
 * and do not include an unselected cell. The encoder uses this before sending
 * a generation so missing pixels cannot be hidden by atlas packing.
 */
export function screenSectorsMatchTiles(
  sectors: readonly ScreenTileSector[],
  tiles: readonly number[],
  tileColumns: number,
  tileRows: number,
): boolean {
  if (
    !Number.isInteger(tileColumns) ||
    !Number.isInteger(tileRows) ||
    tileColumns < 1 ||
    tileRows < 1
  ) {
    return false;
  }
  const tileCount = tileColumns * tileRows;
  const expected = new Uint8Array(tileCount);
  const actual = new Uint8Array(tileCount);
  for (const tile of tiles) {
    if (!Number.isInteger(tile) || tile < 0 || tile >= tileCount) return false;
    expected[tile] = 1;
  }
  for (const sector of sectors) {
    if (
      !Number.isInteger(sector.column) ||
      !Number.isInteger(sector.row) ||
      !Number.isInteger(sector.columnSpan) ||
      !Number.isInteger(sector.rowSpan) ||
      sector.column < 0 ||
      sector.row < 0 ||
      sector.columnSpan < 1 ||
      sector.rowSpan < 1 ||
      sector.column + sector.columnSpan > tileColumns ||
      sector.row + sector.rowSpan > tileRows ||
      sector.segmentId !==
        screenSectorId(
          sector.column,
          sector.row,
          sector.columnSpan,
          sector.rowSpan,
        )
    ) {
      return false;
    }
    for (let row = sector.row; row < sector.row + sector.rowSpan; row += 1) {
      for (
        let column = sector.column;
        column < sector.column + sector.columnSpan;
        column += 1
      ) {
        const tile = row * tileColumns + column;
        actual[tile] = (actual[tile] ?? 0) + 1;
        if (actual[tile] !== 1) return false;
      }
    }
  }
  return expected.every((selected, tile) => selected === actual[tile]);
}
