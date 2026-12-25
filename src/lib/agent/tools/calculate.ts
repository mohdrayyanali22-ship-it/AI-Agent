import { z } from "zod";
import type { ToolResult } from "./webSearch";

const inputSchema = z.object({ expression: z.string().min(1) });

class Parser {
  private position = 0;
  constructor(private readonly input: string) {}

  parse(): number {
    const value = this.expression();
    this.skipWhitespace();
    if (this.position !== this.input.length) throw new Error("calculate invalid input near \"" + this.input.slice(this.position) + "\"");
    return value;
  }

  private expression(): number {
    let value = this.term();
    while (true) {
      this.skipWhitespace();
      const operator = this.input[this.position];
      if (operator !== "+" && operator !== "-") return value;
      this.position += 1;
      const right = this.term();
      value = operator === "+" ? value + right : value - right;
    }
  }

  private term(): number {
    let value = this.unary();
    while (true) {
      this.skipWhitespace();
      const operator = this.input[this.position];
      if (operator !== "*" && operator !== "/") return value;
      this.position += 1;
      const right = this.unary();
      if (operator === "/" && right === 0) throw new Error("calculate division by zero");
      value = operator === "*" ? value * right : value / right;
    }
  }

  private unary(): number {
    this.skipWhitespace();
    const operator = this.input[this.position];
    if (operator === "+" || operator === "-") {
      this.position += 1;
      const value = this.unary();
      return operator === "-" ? -value : value;
    }
    return this.power();
  }

  private power(): number {
    const value = this.primary();
    this.skipWhitespace();
    if (this.input[this.position] !== "^") return value;
    this.position += 1;
    return Math.pow(value, this.unary());
  }

  private primary(): number {
    this.skipWhitespace();
    const functionMatch = this.input.slice(this.position).match(/^(sum|avg|min|max)(?![A-Za-z0-9_])/i);
    if (functionMatch) {
      const functionName = functionMatch[1].toLowerCase();
      this.position += functionMatch[0].length;
      this.skipWhitespace();
      const close = this.input[this.position] === "[" ? "]" : ")";
      const open = this.input[this.position] === "[" ? "[" : "(";
      this.expect(open);
      const values: number[] = [];
      this.skipWhitespace();
      if (this.input[this.position] !== close) {
        while (true) {
          values.push(this.expression());
          this.skipWhitespace();
          if (this.input[this.position] !== ",") break;
          this.position += 1;
        }
      }
      this.expect(close);
      if (values.length === 0) throw new Error(`calculate ${functionName} requires at least one value`);
      if (functionName === "sum") return values.reduce((total, value) => total + value, 0);
      if (functionName === "avg") return values.reduce((total, value) => total + value, 0) / values.length;
      return functionName === "min" ? Math.min(...values) : Math.max(...values);
    }
    if (this.input[this.position] === "(") {
      this.position += 1;
      const value = this.expression();
      this.expect(")");
      return value;
    }
    const match = this.input.slice(this.position).match(/^(?:\d+(?:\.\d*)?|\.\d+)/);
    if (!match) throw new Error("calculate invalid input near \"" + this.input.slice(this.position) + "\"");
    this.position += match[0].length;
    return Number(match[0]);
  }

  private expect(character: string): void {
    this.skipWhitespace();
    if (this.input[this.position] !== character) throw new Error("calculate expected \"" + character + "\"");
    this.position += 1;
  }

  private skipWhitespace(): void {
    while (/\s/.test(this.input[this.position] ?? "")) this.position += 1;
  }
}

export function evaluateExpression(expression: string): number {
  const normalized = expression
    .replace(/\b(sum|avg|min|max)\s*\(\s*\[/gi, "$1(")
    .replace(/\]\s*\)/g, ")");
  const value = new Parser(normalized).parse();
  if (!Number.isFinite(value)) throw new Error("calculate result is not finite");
  return value;
}

export const calculateTool = {
  name: "calculate",
  description: "Supports + - * / ^, parentheses, unary minus, sum/avg/min/max over comma-separated values or a bracketed list. No variables.",
  inputSchema,
  async run(input: unknown): Promise<ToolResult> {
    const { expression } = inputSchema.parse(input);
    const value = evaluateExpression(expression);
    return { output: Number(value.toFixed(2)).toString(), sources: [] };
  },
};
