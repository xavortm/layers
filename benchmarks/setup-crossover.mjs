import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const BASE = path.join(ROOT, "benchmarks", "crossover");
const SIZES = [50, 150, 300, 500, 1000, 2000];

const TYPES_TS = `export type Currency = "USD" | "EUR" | "GBP";

export interface LineItem {
  sku: string;
  unitPriceCents: number;
  qty: number;
  taxable: boolean;
}

export interface Discount {
  kind: "percent" | "flat";
  value: number; // 0..100 for percent, cents for flat
}

export interface CheckoutInput {
  items: LineItem[];
  shippingCents: number;
  discount?: Discount;
  currency: Currency;
}

export interface CheckoutSummary {
  subtotalCents: number;
  discountCents: number;
  shippingCents: number;
  totalCents: number;
}
`;

const TARGET_METHOD = `  /**
   * Computes final checkout summary for a list of line items.
   */
  computeCheckoutTotal(input: CheckoutInput): CheckoutSummary {
    const subtotalCents = input.items.reduce(
      (sum, item) => sum + item.unitPriceCents * item.qty,
      0
    );
    const preDiscount = subtotalCents + input.shippingCents;
    let discountCents = 0;
    if (input.discount) {
      if (input.discount.kind === "percent") {
        discountCents = Math.floor((preDiscount * input.discount.value) / 100);
      } else {
        discountCents = input.discount.value;
      }
    }
    const totalCents = preDiscount - discountCents;
    return {
      subtotalCents,
      discountCents,
      shippingCents: input.shippingCents,
      totalCents,
    };
  }`;

function makeHelperMethod(idx) {
  const domains = ["inventory", "audit", "pricing", "shipping", "tax", "loyalty", "fraud", "billing"];
  const domain = domains[idx % domains.length];
  return `  /**
   * Evaluates ${domain} rule #${idx} for order telemetry and reconciliation.
   */
  evaluate${domain[0].toUpperCase()}${domain.slice(1)}Rule${idx}(
    items: LineItem[],
    thresholdCents: number
  ): { passed: boolean; metric: number; tag: string } {
    let metric = 0;
    for (const item of items) {
      if (item.qty <= 0) continue;
      const lineTotal = item.unitPriceCents * item.qty;
      metric += item.taxable ? Math.round(lineTotal * 1.05) : lineTotal;
    }
    const passed = metric >= thresholdCents;
    return { passed, metric, tag: "${domain}_rule_${idx}" };
  }`;
}

function buildServiceTs(targetLines) {
  const header = [
    `import type { CheckoutInput, CheckoutSummary, LineItem } from "./types.ts";`,
    ``,
    `export class CommerceService {`,
  ];
  const footer = [`}`];

  const targetBlock = TARGET_METHOD.split("\n");
  const baseCount = header.length + targetBlock.length + footer.length;

  if (targetLines <= baseCount + 6) {
    // 50-line file: pad with a couple of small helpers before & after
    const lines = [...header, ...targetBlock];
    let idx = 1;
    while (lines.length + footer.length < targetLines) {
      lines.push(``);
      lines.push(`  formatCents${idx}(cents: number): string {`);
      lines.push(`    return \`$\${(cents / 100).toFixed(2)}\`;`);
      lines.push(`  }`);
      idx++;
    }
    lines.push(...footer);
    return lines.slice(0, targetLines - 1).concat("}").join("\n") + "\n";
  }

  const neededHelperLines = targetLines - baseCount;
  const sampleHelperLines = makeHelperMethod(1).split("\n").length + 1;
  const totalHelpers = Math.max(1, Math.floor(neededHelperLines / sampleHelperLines));
  // Place target method at ~65% through the file
  const beforeCount = Math.floor(totalHelpers * 0.65);
  const afterCount = totalHelpers - beforeCount;

  const parts = [...header];
  let idx = 1;
  for (let i = 0; i < beforeCount; i++) {
    parts.push(...makeHelperMethod(idx++).split("\n"), "");
  }
  parts.push(...targetBlock, "");
  for (let i = 0; i < afterCount; i++) {
    parts.push(...makeHelperMethod(idx++).split("\n"), "");
  }
  while (parts.length + footer.length < targetLines) {
    parts.push(`  // padding line ${parts.length + 1}`);
  }
  parts.push(...footer);
  return parts.join("\n") + "\n";
}

const TEST_TS = `import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CommerceService } from "../src/service.ts";

describe("CommerceService", () => {
  test("computes total without discount", () => {
    const svc = new CommerceService();
    const res = svc.computeCheckoutTotal({
      items: [{ sku: "A1", unitPriceCents: 1000, qty: 2, taxable: true }],
      shippingCents: 500,
      currency: "USD",
    });
    assert.equal(res.subtotalCents, 2000);
    assert.equal(res.discountCents, 0);
    assert.equal(res.totalCents, 2500);
  });
});
`;

fs.rmSync(BASE, { recursive: true, force: true });
fs.mkdirSync(BASE, { recursive: true });

const summary = [];
for (const size of SIZES) {
  const serviceCode = buildServiceTs(size);
  const actualLines = serviceCode.trimEnd().split("\n").length;
  for (const arm of ["raw", "layers"]) {
    const dir = path.join(BASE, `${arm}-${size}`);
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "test"), { recursive: true });
    fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"));
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify(
        {
          name: `crossover-${arm}-${size}`,
          type: "module",
          scripts: {
            typecheck: "tsc --noEmit",
            test: "node --test test/*.test.ts",
          },
        },
        null,
        2
      )
    );
    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2023",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            skipLibCheck: true,
            noEmit: true,
            rewriteRelativeImportExtensions: true,
          },
          include: ["src/**/*.ts", "test/**/*.ts"],
        },
        null,
        2
      )
    );
    fs.writeFileSync(path.join(dir, "src/types.ts"), TYPES_TS);
    fs.writeFileSync(path.join(dir, "src/service.ts"), serviceCode);
    fs.writeFileSync(path.join(dir, "test/service.test.ts"), TEST_TS);
  }
  summary.push({ target: size, actualLines });
}

console.log(JSON.stringify(summary));
