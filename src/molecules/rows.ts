import { extname } from 'node:path';

/** The input formats `denylist add` reads. */
export const FORMATS = ['smi', 'csv', 'tsv', 'sdf'] as const;
export type Format = (typeof FORMATS)[number];

const EXTENSIONS: Readonly<Record<string, Format>> = {
  '.smi': 'smi',
  '.txt': 'smi',
  '.csv': 'csv',
  '.tsv': 'tsv',
  '.sdf': 'sdf',
  '.sd': 'sdf',
};

/** One structure to import, and where it sits: a line number, or a record number in an SDF. */
export interface Row {
  readonly at: number;
  readonly text: string;
}

/** The rows of an input, and what their numbers count. */
export interface Rows {
  readonly rows: readonly Row[];
  readonly unit: 'line' | 'record';
}

/** The input can't be read as its format; the message never holds a cell's content. */
export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InputError';
  }
}

/** The format a file's extension names, or undefined. */
export const formatOf = (path: string): Format | undefined =>
  EXTENSIONS[extname(path).toLowerCase()];

/** RFC 4180 records: quoted cells may hold the delimiter, a doubled quote and line breaks. */
function records(text: string, delimiter: string): { line: number; cells: string[] }[] {
  const out: { line: number; cells: string[] }[] = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let start = 1;
  for (let i = 0; i < text.length; i++) {
    const char = text.charAt(i);
    if (quoted) {
      if (char === '"' && text.charAt(i + 1) === '"') {
        cell += '"';
        i++;
      } else if (char === '"') quoted = false;
      else {
        if (char === '\n') line++;
        cell += char;
      }
    } else if (char === '"' && cell === '') quoted = true;
    else if (char === delimiter) {
      cells.push(cell);
      cell = '';
    } else if (char === '\n') {
      out.push({ line: start, cells: [...cells, cell] });
      cells = [];
      cell = '';
      line++;
      start = line;
    } else if (char !== '\r') cell += char;
  }
  if (quoted) throw new InputError(`line ${String(start)}: a quoted cell never ends`);
  if (cell !== '' || cells.length > 0) out.push({ line: start, cells: [...cells, cell] });
  return out;
}

function columnOf(header: readonly string[], column: string | undefined): number {
  const names = header.map((name) => name.trim().toLowerCase());
  if (column !== undefined) {
    const index = names.indexOf(column.toLowerCase());
    if (index < 0) throw new InputError(`no column "${column}" in the header`);
    return index;
  }
  const found = names.flatMap((name, i) => (name.endsWith('smiles') ? [i] : []));
  if (found.length === 1) return Number(found[0]);
  throw new InputError(
    `${found.length === 0 ? 'no column named smiles' : 'more than one smiles column'}: name one with --column`,
  );
}

function tableRows(text: string, delimiter: string, column: string | undefined): Row[] {
  const [header, ...body] = records(text, delimiter);
  if (header === undefined) return [];
  const index = columnOf(header.cells, column);
  return body
    .filter((record) => record.cells.some((cell) => cell.trim() !== ''))
    .map((record) => ({ at: record.line, text: (record.cells[index] ?? '').trim() }));
}

/** The structures in `text`, read as `format`; `column` picks a table's column. */
export function rowsOf(text: string, format: Format, column?: string): Rows {
  if (format === 'sdf') {
    // Split on the $$$$ line and its line break only: a record's first line, its title, is often
    // empty and must survive (12-08 probe).
    const blocks = text.split(/^\$\$\$\$[ \t]*(?:\r?\n|$)/m);
    const rows = blocks
      .map((block, i) => ({ at: i + 1, text: block }))
      .filter((row) => row.text.trim() !== '');
    return { rows, unit: 'record' };
  }
  if (format === 'smi') {
    const rows = text.split('\n').flatMap((line, i) => {
      const word = line.trim().split(/\s+/, 1).join('');
      return word === '' || word.startsWith('#') ? [] : [{ at: i + 1, text: word }];
    });
    return { rows, unit: 'line' };
  }
  return { rows: tableRows(text, format === 'csv' ? ',' : '\t', column), unit: 'line' };
}
