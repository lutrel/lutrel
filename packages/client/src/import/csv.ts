/**
 * RFC 4180 rows: quoted cells may hold commas, doubled quotes and line breaks.
 * A leading BOM is dropped, `\r\n` and `\n` both end a row, blank rows are skipped.
 */
export function parseCsv(text: string): string[][] {
  const input = text.startsWith("﻿") ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";

  const endCell = () => {
    row.push(cell);
    cell = "";
  };
  const endRow = () => {
    endCell();
    if (row.length > 1 || row[0] !== "") rows.push(row);
    row = [];
  };

  let i = 0;
  while (i < input.length) {
    const char = input[i];
    if (char === '"') {
      const [value, end] = quotedText(input, i + 1);
      cell += value;
      i = end;
      continue;
    }
    i++;
    if (char === ",") endCell();
    else if (char === "\n") endRow();
    else if (char === "\r") {
      if (input[i] === "\n") i++;
      endRow();
    } else cell += char;
  }
  if (cell !== "" || row.length > 0) endRow();
  return rows;
}

/** The text of a quoted part from `start` (after its opening quote) and where it ends; `""` is a quote. */
function quotedText(input: string, start: number): [value: string, end: number] {
  let value = "";
  let at = start;
  for (;;) {
    const quote = input.indexOf('"', at);
    if (quote === -1) return [value + input.slice(at), input.length];
    value += input.slice(at, quote);
    if (input[quote + 1] !== '"') return [value, quote + 1];
    value += '"';
    at = quote + 2;
  }
}

/** Rows as objects keyed by the header row, header names lowercased. */
export function csvRecords(rows: string[][]): Record<string, string>[] {
  const [header, ...body] = rows;
  if (!header) return [];
  const keys = header.map((name) => name.trim().toLowerCase());
  return body.map((cells) => Object.fromEntries(keys.map((key, i) => [key, cells[i] ?? ""])));
}
