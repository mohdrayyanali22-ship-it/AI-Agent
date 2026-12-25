import { describe, expect, it } from "vitest";
import { checkMarkdownTables, parseMoneyCell } from "../src/lib/agent/tableCheck";

describe("table arithmetic checks", () => {
  it("accepts a correct row and column total", () => {
    const markdown = "| Item | Seeds | Labor | Total |\n| --- | ---: | ---: | ---: |\n| Crop A | ₹100 | ₹200 | ₹300 |\n| Total | ₹100 | ₹200 | ₹300 |";
    expect(checkMarkdownTables(markdown)).toEqual([]);
  });

  it("detects wrong column and row totals", () => {
    const markdown = "| Item | Seeds | Labor | Total |\n| --- | ---: | ---: | ---: |\n| Crop A | 100 | 200 | 302 |\n| Total | 102 | 200 | 302 |";
    const mismatches = checkMarkdownTables(markdown);
    expect(mismatches).toEqual(expect.arrayContaining([
      expect.objectContaining({ rowLabel: "Crop A", columnLabel: "Total", stated: 302, expected: 300 }),
      expect.objectContaining({ rowLabel: "Total", columnLabel: "Seeds", stated: 102, expected: 100 }),
    ]));
  });

  it("parses lakh-grouped currency cells", () => {
    expect(parseMoneyCell("**₹1,06,50,000**")).toBe(10650000);
    expect(parseMoneyCell("Rs. -1,06,50,000")).toBe(-10650000);
  });

  it("ignores tables without total rows or total columns", () => {
    const markdown = "| Item | Seeds | Labor |\n| --- | ---: | ---: |\n| Crop A | 100 | 200 |";
    expect(checkMarkdownTables(markdown)).toEqual([]);
  });
});
