// Reads a few drawn letters back from the terminal's canvas, to notice text that is there but not visible.
import type { IBufferCell, Terminal } from "@xterm/xterm";

const SAMPLED_ROWS = 2;
const LETTER = /^[A-Za-z0-9]$/;

export type GlyphReading = { read: number; missing: number };
type Row = { row: number; cols: number[] };

/** A letter that must differ from the background: no hidden, inverse, filled or near black cells. */
function mustShow(cell: IBufferCell) {
  if (!LETTER.test(cell.getChars()) || !cell.isBgDefault() || cell.isInverse() || cell.isInvisible()) return false;
  if (cell.isFgDefault()) return true;
  const color = cell.getFgColor();
  if (cell.isFgPalette()) return color < 16 && color % 8 !== 0;
  return Math.max(color >> 16 & 255, color >> 8 & 255, color & 255) >= 128;
}

/** The visible rows with the most letters. */
export function letterRows(term: Pick<Terminal, "buffer" | "cols" | "rows">): Row[] {
  const buffer = term.buffer.active;
  const rows: Row[] = [];
  for (let row = 0; row < term.rows; row++) {
    const line = buffer.getLine(buffer.viewportY + row);
    const cols: number[] = [];
    for (let col = 0; line && col < term.cols; col++) {
      const cell = line.getCell(col);
      if (cell && mustShow(cell)) cols.push(col);
    }
    if (cols.length) rows.push({ row, cols });
  }
  return rows.sort((a, b) => b.cols.length - a.cols.length).slice(0, SAMPLED_ROWS);
}

/** How many of these cells are one flat colour in an RGBA strip that is one row high. */
export function flatCells(pixels: Uint8Array, width: number, height: number, cellWidth: number, cols: number[]) {
  return cols.filter(col => {
    const left = Math.round(col * cellWidth) + 1;
    const right = Math.min(width, Math.round((col + 1) * cellWidth) - 1);
    const first = left * 4;
    for (let y = 0; y < height; y++) {
      for (let x = left; x < right; x++) {
        const at = (y * width + x) * 4;
        for (let channel = 0; channel < 4; channel++) {
          if (pixels[at + channel] !== pixels[first + channel]) return false;
        }
      }
    }
    return true;
  }).length;
}

/** Call right after a frame was drawn: the drawing buffer is only readable in that task. */
export function readGlyphs(term: Terminal): GlyphReading | null {
  const canvases = term.element?.querySelectorAll<HTMLCanvasElement>(".xterm-screen canvas") ?? [];
  for (const canvas of canvases) {
    const gl = canvas.getContext("webgl2");
    if (!gl) continue;
    if (gl.isContextLost()) return null;
    const cellWidth = canvas.width / term.cols;
    const cellHeight = canvas.height / term.rows;
    const reading = { read: 0, missing: 0 };
    for (const { row, cols } of letterRows(term)) {
      const height = Math.floor(cellHeight);
      const pixels = new Uint8Array(canvas.width * height * 4);
      gl.readPixels(0, Math.round(canvas.height - (row + 1) * cellHeight), canvas.width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      reading.read += cols.length;
      reading.missing += flatCells(pixels, canvas.width, height, cellWidth, cols);
    }
    return reading;
  }
  return null;
}
