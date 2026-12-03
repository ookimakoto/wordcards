// @ts-check
// CSV / TSV を読む小さなパーサ。引用符（"）で囲んだセルの中の区切り文字・改行・"" に対応する。

/**
 * 1 行目にタブがあれば TSV（表計算ソフトからの貼り付け）、なければ CSV
 * @param {string} text
 * @returns {',' | '\t'}
 */
export function detectDelimiter(text) {
  const first = text.split(/\r\n|\n|\r/, 1)[0] ?? '';
  return first.includes('\t') ? '\t' : ',';
}

/**
 * @typedef {Object} CsvRow
 * @property {string[]} cells
 * @property {number} line   この行が始まる、ファイルの中の行番号（1 から）
 */

export class CsvError extends Error {
  /** @param {string} message @param {number} line */
  constructor(message, line) { super(message); this.line = line; }
}

/**
 * @param {string} text
 * @param {',' | '\t'} delim
 * @returns {CsvRow[]}
 */
export function parseCsv(text, delim) {
  /** @type {CsvRow[]} */
  const rows = [];
  /** @type {string[]} */
  let cells = [];
  let field = '';
  let quoted = false;      // 引用符の中にいる
  let wasQuoted = false;   // このセルは引用符で始まった
  let line = 1;
  let rowLine = 1;
  let i = 0;
  const n = text.length;

  const endField = () => { cells.push(field); field = ''; wasQuoted = false; };
  const endRow = () => { endField(); rows.push({ cells, line: rowLine }); cells = []; };

  while (i < n) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      if (c === '\r' || c === '\n') {
        field += '\n';
        line++;
        i += c === '\r' && text[i + 1] === '\n' ? 2 : 1;
        continue;
      }
      field += c; i++; continue;
    }
    if (c === '"' && field === '' && !wasQuoted) { quoted = true; wasQuoted = true; i++; continue; }
    if (c === delim) { endField(); i++; continue; }
    if (c === '\r' || c === '\n') {
      endRow();
      line++;
      i += c === '\r' && text[i + 1] === '\n' ? 2 : 1;
      rowLine = line;
      continue;
    }
    field += c; i++;
  }
  if (quoted) throw new CsvError('引用符（"）が閉じられていません', rowLine);
  if (field !== '' || cells.length > 0) endRow();
  return rows;
}
