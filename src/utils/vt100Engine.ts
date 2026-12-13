export interface VtCell {
  char: string;
  fg: string | null;
  bg: string | null;
  bold: boolean;
  dim: boolean;
  underline: boolean;
  inverse: boolean;
}

export interface VtScreenState {
  cols: number;
  rows: number;
  cursorRow: number;
  cursorCol: number;
  grid: VtCell[][];
  scrollback: VtCell[][];
}

const ANSI_FG_COLORS: Record<number, string> = {
  30: '#1e293b',
  31: '#ef4444',
  32: '#22c55e',
  33: '#f59e0b',
  34: '#3b82f6',
  35: '#a855f7',
  36: '#06b6d4',
  37: '#e2e8f0',
  90: '#64748b',
  91: '#f87171',
  92: '#4ade80',
  93: '#fbbf24',
  94: '#60a5fa',
  95: '#c084fc',
  96: '#22d3ee',
  97: '#f8fafc',
};

const ANSI_BG_COLORS: Record<number, string> = {
  40: '#0f172a',
  41: '#991b1b',
  42: '#166534',
  43: '#92400e',
  44: '#1e40af',
  45: '#6b21a8',
  46: '#155e75',
  47: '#cbd5e1',
  100: '#334155',
  101: '#dc2626',
  102: '#16a34a',
  103: '#d97706',
  104: '#2563eb',
  105: '#9333ea',
  106: '#0891b2',
  107: '#f1f5f9',
};

function createEmptyCell(): VtCell {
  return {
    char: ' ',
    fg: null,
    bg: null,
    bold: false,
    dim: false,
    underline: false,
    inverse: false,
  };
}

function createEmptyRow(cols: number): VtCell[] {
  return Array.from({ length: cols }, () => createEmptyCell());
}

export class Vt100Emulator {
  private cols: number;
  private rows: number;
  private cursorRow = 0;
  private cursorCol = 0;
  private grid: VtCell[][];
  private scrollback: VtCell[][] = [];
  private maxScrollback = 400;

  private currentFg: string | null = null;
  private currentBg: string | null = null;
  private bold = false;
  private dim = false;
  private underline = false;
  private inverse = false;

  private parseState: 'normal' | 'esc' | 'csi' | 'osc' = 'normal';
  private csiBuffer = '';

  constructor(cols = 96, rows = 26) {
    this.cols = cols;
    this.rows = rows;
    this.grid = Array.from({ length: rows }, () => createEmptyRow(cols));
  }

  public reset(): void {
    this.cursorRow = 0;
    this.cursorCol = 0;
    this.grid = Array.from({ length: this.rows }, () => createEmptyRow(this.cols));
    this.scrollback = [];
    this.resetAttributes();
    this.parseState = 'normal';
    this.csiBuffer = '';
  }

  private resetAttributes(): void {
    this.currentFg = null;
    this.currentBg = null;
    this.bold = false;
    this.dim = false;
    this.underline = false;
    this.inverse = false;
  }

  public writeBytes(bytes: number[]): void {
    const text = new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes));
    this.writeText(text);
  }

  public writeText(text: string): void {
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      const code = text.charCodeAt(i);

      if (this.parseState === 'normal') {
        if (code === 0x1b) {
          this.parseState = 'esc';
        } else if (ch === '\r') {
          this.cursorCol = 0;
        } else if (ch === '\n') {
          this.lineFeed();
        } else if (ch === '\b' || code === 0x7f) {
          if (this.cursorCol > 0) {
            this.cursorCol--;
          }
        } else if (ch === '\t') {
          const nextTab = Math.min(this.cols - 1, (Math.floor(this.cursorCol / 8) + 1) * 8);
          this.cursorCol = nextTab;
        } else if (code >= 32) {
          this.putChar(ch);
        }
      } else if (this.parseState === 'esc') {
        if (ch === '[') {
          this.parseState = 'csi';
          this.csiBuffer = '';
        } else if (ch === ']') {
          this.parseState = 'osc';
        } else if (ch === 'c') {
          this.reset();
        } else {
          this.parseState = 'normal';
        }
      } else if (this.parseState === 'osc') {
        if (code === 0x07 || ch === '\\') {
          this.parseState = 'normal';
        }
      } else if (this.parseState === 'csi') {
        if (code >= 0x40 && code <= 0x7e) {
          this.handleCsi(this.csiBuffer, ch);
          this.parseState = 'normal';
          this.csiBuffer = '';
        } else {
          this.csiBuffer += ch;
        }
      }
    }
  }

  private putChar(ch: string): void {
    if (this.cursorCol >= this.cols) {
      this.cursorCol = 0;
      this.lineFeed();
    }
    this.grid[this.cursorRow][this.cursorCol] = {
      char: ch,
      fg: this.currentFg,
      bg: this.currentBg,
      bold: this.bold,
      dim: this.dim,
      underline: this.underline,
      inverse: this.inverse,
    };
    this.cursorCol++;
  }

  private lineFeed(): void {
    if (this.cursorRow < this.rows - 1) {
      this.cursorRow++;
    } else {
      const topRow = this.grid.shift();
      if (topRow) {
        this.scrollback.push(topRow);
        if (this.scrollback.length > this.maxScrollback) {
          this.scrollback.shift();
        }
      }
      this.grid.push(createEmptyRow(this.cols));
    }
  }

  private handleCsi(rawParams: string, cmd: string): void {
    const cleanParams = rawParams.replace(/^[?>]/, '');
    const params = cleanParams === '' ? [] : cleanParams.split(';').map((p) => (p === '' ? 0 : parseInt(p, 10)));

    switch (cmd) {
      case 'H':
      case 'f': {
        const row = Math.max(1, params[0] || 1) - 1;
        const col = Math.max(1, params[1] || 1) - 1;
        this.cursorRow = Math.min(this.rows - 1, row);
        this.cursorCol = Math.min(this.cols - 1, col);
        break;
      }
      case 'A': {
        const n = Math.max(1, params[0] || 1);
        this.cursorRow = Math.max(0, this.cursorRow - n);
        break;
      }
      case 'B': {
        const n = Math.max(1, params[0] || 1);
        this.cursorRow = Math.min(this.rows - 1, this.cursorRow + n);
        break;
      }
      case 'C': {
        const n = Math.max(1, params[0] || 1);
        this.cursorCol = Math.min(this.cols - 1, this.cursorCol + n);
        break;
      }
      case 'D': {
        const n = Math.max(1, params[0] || 1);
        this.cursorCol = Math.max(0, this.cursorCol - n);
        break;
      }
      case 'G': {
        const col = Math.max(1, params[0] || 1) - 1;
        this.cursorCol = Math.min(this.cols - 1, col);
        break;
      }
      case 'J': {
        const mode = params[0] || 0;
        if (mode === 2 || mode === 3) {
          this.grid = Array.from({ length: this.rows }, () => createEmptyRow(this.cols));
          if (mode === 3) this.scrollback = [];
        } else if (mode === 0) {
          for (let c = this.cursorCol; c < this.cols; c++) {
            this.grid[this.cursorRow][c] = createEmptyCell();
          }
          for (let r = this.cursorRow + 1; r < this.rows; r++) {
            this.grid[r] = createEmptyRow(this.cols);
          }
        } else if (mode === 1) {
          for (let r = 0; r < this.cursorRow; r++) {
            this.grid[r] = createEmptyRow(this.cols);
          }
          for (let c = 0; c <= this.cursorCol; c++) {
            this.grid[this.cursorRow][c] = createEmptyCell();
          }
        }
        break;
      }
      case 'K': {
        const mode = params[0] || 0;
        if (mode === 0) {
          for (let c = this.cursorCol; c < this.cols; c++) {
            this.grid[this.cursorRow][c] = createEmptyCell();
          }
        } else if (mode === 1) {
          for (let c = 0; c <= this.cursorCol; c++) {
            this.grid[this.cursorRow][c] = createEmptyCell();
          }
        } else if (mode === 2) {
          this.grid[this.cursorRow] = createEmptyRow(this.cols);
        }
        break;
      }
      case 'm': {
        const codes = params.length === 0 ? [0] : params;
        for (const c of codes) {
          if (c === 0) {
            this.resetAttributes();
          } else if (c === 1) {
            this.bold = true;
          } else if (c === 2) {
            this.dim = true;
          } else if (c === 4) {
            this.underline = true;
          } else if (c === 7) {
            this.inverse = true;
          } else if (c === 22) {
            this.bold = false;
            this.dim = false;
          } else if (c === 24) {
            this.underline = false;
          } else if (c === 27) {
            this.inverse = false;
          } else if (c === 39) {
            this.currentFg = null;
          } else if (c === 49) {
            this.currentBg = null;
          } else if (ANSI_FG_COLORS[c]) {
            this.currentFg = ANSI_FG_COLORS[c];
          } else if (ANSI_BG_COLORS[c]) {
            this.currentBg = ANSI_BG_COLORS[c];
          }
        }
        break;
      }
      default:
        break;
    }
  }

  public getSnapshot(): VtScreenState {
    return {
      cols: this.cols,
      rows: this.rows,
      cursorRow: this.cursorRow,
      cursorCol: this.cursorCol,
      grid: this.grid.map((row) => row.map((cell) => ({ ...cell }))),
      scrollback: this.scrollback.map((row) => row.map((cell) => ({ ...cell }))),
    };
  }
}

export function keyEventToVtBytes(e: {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}): number[] | null {
  if (e.metaKey) return null;

  if (e.ctrlKey && e.key.length === 1) {
    const upper = e.key.toUpperCase().charCodeAt(0);
    if (upper >= 65 && upper <= 90) {
      return [upper - 64]; // Ctrl+A = 1 .. Ctrl+C = 3 .. Ctrl+Z = 26
    }
  }

  switch (e.key) {
    case 'Enter':
      return [0x0d];
    case 'Backspace':
      return [0x08];
    case 'Tab':
      return [0x09];
    case 'Escape':
      return [0x1b];
    case 'ArrowUp':
      return [0x1b, 0x5b, 0x41];
    case 'ArrowDown':
      return [0x1b, 0x5b, 0x42];
    case 'ArrowRight':
      return [0x1b, 0x5b, 0x43];
    case 'ArrowLeft':
      return [0x1b, 0x5b, 0x44];
    case 'Home':
      return [0x1b, 0x5b, 0x48];
    case 'End':
      return [0x1b, 0x5b, 0x46];
    default:
      if (e.key.length === 1) {
        return Array.from(new TextEncoder().encode(e.key));
      }
      return null;
  }
}
