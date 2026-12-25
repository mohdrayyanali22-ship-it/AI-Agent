export interface TableMismatch {
  lineIndex: number;
  cellIndex: number;
  rowLabel: string;
  columnLabel: string;
  stated: number;
  expected: number;
}

export function parseMoneyCell(cell: string): number | undefined {
  const cleaned = cell
    .replaceAll("**", "")
    .replaceAll("`", "")
    .replace(/₹|Rs\.?|INR|USD|EUR|GBP|\$/gi, "")
    .replaceAll(",", "")
    .trim();
  const match = cleaned.match(/[-+]?\d+(?:\.\d+)?/);
  if (!match) return undefined;
  const value = Number(match[0]);
  return Number.isFinite(value) ? value : undefined;
}

function cells(line: string): string[] {
  const trimmed = line.trim();
  const withoutEdges = trimmed.startsWith("|") ? trimmed.slice(1) : trimmed;
  const content = withoutEdges.endsWith("|") ? withoutEdges.slice(0, -1) : withoutEdges;
  return content.split("|").map((cell) => cell.trim());
}

function isSeparator(line: string): boolean {
  return cells(line).length > 0 && cells(line).every((cell) => /^:?-{3,}:?$/.test(cell));
}

function isTotal(value: string): boolean {
  return /total/i.test(value);
}

function closeEnough(actual: number, expected: number): boolean {
  return Math.abs(actual - expected) <= 1;
}

export function checkMarkdownTables(markdown: string): TableMismatch[] {
  const lines = markdown.split("\n");
  const mismatches: TableMismatch[] = [];

  for (let headerIndex = 0; headerIndex < lines.length - 1; headerIndex += 1) {
    if (!lines[headerIndex].includes("|") || !isSeparator(lines[headerIndex + 1])) continue;
    const headers = cells(lines[headerIndex]);
    const rows: Array<{ lineIndex: number; values: string[] }> = [];
    let rowIndex = headerIndex + 2;
    while (rowIndex < lines.length && lines[rowIndex].includes("|") && lines[rowIndex].trim() !== "") {
      rows.push({ lineIndex: rowIndex, values: cells(lines[rowIndex]) });
      rowIndex += 1;
    }
    const totalColumns = headers.map((header, index) => isTotal(header) ? index : -1).filter((index) => index >= 0);
    const totalRows = rows.filter((row) => isTotal(row.values[0] ?? ""));
    const dataRows = rows.filter((row) => !isTotal(row.values[0] ?? ""));

    for (const row of rows) {
      if (isTotal(row.values[0] ?? "")) continue;
      for (const columnIndex of totalColumns) {
        const stated = parseMoneyCell(row.values[columnIndex] ?? "");
        if (stated === undefined) continue;
        const expected = row.values.reduce((sum, value, index) => {
          if (index === 0 || totalColumns.includes(index)) return sum;
          return sum + (parseMoneyCell(value) ?? 0);
        }, 0);
        if (!closeEnough(stated, expected)) {
          mismatches.push({
            lineIndex: row.lineIndex,
            cellIndex: columnIndex,
            rowLabel: row.values[0] ?? "Total",
            columnLabel: headers[columnIndex] ?? "Total",
            stated,
            expected,
          });
        }
      }
    }

    for (const row of totalRows) {
      for (let columnIndex = 1; columnIndex < headers.length; columnIndex += 1) {
        if (totalColumns.includes(columnIndex)) continue;
        const stated = parseMoneyCell(row.values[columnIndex] ?? "");
        if (stated === undefined) continue;
        const expected = dataRows.reduce((sum, dataRow) => sum + (parseMoneyCell(dataRow.values[columnIndex] ?? "") ?? 0), 0);
        if (!closeEnough(stated, expected)) {
          mismatches.push({
            lineIndex: row.lineIndex,
            cellIndex: columnIndex,
            rowLabel: row.values[0] ?? "Total",
            columnLabel: headers[columnIndex] ?? "Column",
            stated,
            expected,
          });
        }
      }
    }
  }

  return mismatches;
}

export function formatTableMismatch(mismatch: TableMismatch): string {
  return `Row '${mismatch.rowLabel}', column '${mismatch.columnLabel}' says ${mismatch.stated.toLocaleString("en-IN")} but the cells add to ${mismatch.expected.toLocaleString("en-IN")}. Fix the cell or the total and update every summary that uses it.`;
}

function formatReplacement(original: string, value: number): string {
  const formatted = value.toLocaleString(/₹|Rs\.?|INR/i.test(original) ? "en-IN" : "en-US", { maximumFractionDigits: 2 });
  const currency = original.match(/₹|Rs\.?|INR|USD|EUR|GBP|\$/i)?.[0] ?? "";
  const bold = original.includes("**");
  const replacement = `${currency}${formatted}`;
  return bold ? `**${replacement}**` : replacement;
}

export function correctTableTotals(markdown: string, mismatches: TableMismatch[]): string {
  const lines = markdown.split("\n");
  const replacements = new Map<number, TableMismatch[]>();
  for (const mismatch of mismatches) {
    const list = replacements.get(mismatch.lineIndex) ?? [];
    list.push(mismatch);
    replacements.set(mismatch.lineIndex, list);
  }
  for (const [lineIndex, rowMismatches] of replacements) {
    const row = cells(lines[lineIndex]);
    for (const mismatch of rowMismatches) row[mismatch.cellIndex] = formatReplacement(row[mismatch.cellIndex] ?? "", mismatch.expected);
    lines[lineIndex] = `| ${row.join(" | ")} |`;
  }
  return lines.join("\n");
}
