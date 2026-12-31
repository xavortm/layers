import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const REPO_DIR = path.join(ROOT, "benchmarks", "repos", "enterprise-erp");
const WORKTREES_DIR = path.join(ROOT, "benchmarks", "worktrees-large");
const LAYERS_NM = path.join(ROOT, "node_modules");

function writeFiles(baseDir, files) {
  fs.rmSync(baseDir, { recursive: true, force: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(baseDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

/**
 * Generates realistic domain boilerplate methods/functions so files reach 800-1,300 LOC
 * (like real production TypeScript services).
 */
function genDomainFunctions(domain, count) {
  const blocks = [];
  for (let i = 1; i <= count; i++) {
    blocks.push(`
export interface ${domain}MetricRow${i} {
  id: string;
  bucket: string;
  count: number;
  totalCents: number;
  region: "us-east" | "us-west" | "eu-central";
  updatedAt: number;
}

export function compute${domain}Bucket${i}(
  rows: readonly ${domain}MetricRow${i}[],
  region?: "us-east" | "us-west" | "eu-central"
): { count: number; totalCents: number; averageCents: number } {
  let count = 0;
  let totalCents = 0;
  for (const row of rows) {
    if (region && row.region !== region) continue;
    if (row.count <= 0) continue;
    count += row.count;
    totalCents += row.totalCents;
  }
  const averageCents = count > 0 ? Math.round(totalCents / count) : 0;
  return { count, totalCents, averageCents };
}

export function format${domain}Summary${i}(label: string, totalCents: number, count: number): string {
  const dollars = (totalCents / 100).toFixed(2);
  const tag = label.trim().toUpperCase().replace(/[^A-Z0-9_]/g, "_");
  return \`[\${tag}#${i}] items=\${count} total=$\${dollars}\`;
}`);
  }
  return blocks.join("\n");
}

function genExtraModule(name, fnCount) {
  return `// Auto-domain module: ${name}
export const ${name.toUpperCase()}_MODULE_VERSION = "2.4.0";
${genDomainFunctions(name, fnCount)}
`;
}

const files = {
  "package.json": JSON.stringify(
    {
      name: "enterprise-erp",
      version: "2.4.0",
      type: "module",
      scripts: {
        typecheck: "tsc --noEmit",
        test: "node --test test/*.test.ts",
      },
    },
    null,
    2
  ),
  "tsconfig.json": JSON.stringify(
    {
      compilerOptions: {
        target: "ES2023",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        skipLibCheck: true,
        noEmit: true,
        rewriteRelativeImportExtensions: true,
        erasableSyntaxOnly: true,
      },
      include: ["src/**/*.ts", "test/**/*.ts"],
    },
    null,
    2
  ),

  "src/common/types.ts": `export type OrderId = string;
export type InvoiceId = string;
export type CustomerId = string;
export type SkuId = string;

export interface OrderLineItem {
  sku: SkuId;
  qty: number;
  unitPriceCents: number;
}

export type OrderStatus = "pending" | "confirmed" | "shipped" | "cancelled";

export interface Order {
  id: OrderId;
  customerId: CustomerId;
  items: OrderLineItem[];
  subtotalCents: number;
  discountCents: number;
  totalCents: number;
  status: OrderStatus;
  invoiceId?: InvoiceId;
  createdAt: number;
}

export interface Invoice {
  id: InvoiceId;
  orderId: OrderId;
  customerId: CustomerId;
  subtotalCents: number;
  discountCents: number;
  totalCents: number;
  refundedCents: number;
  status: "open" | "paid" | "partially_refunded" | "refunded";
  createdAt: number;
}

export interface StockRecord {
  sku: SkuId;
  available: number;
  reserved: number;
}

export interface InventoryAuditEvent {
  type: "RESERVE" | "RELEASE" | "RESTOCK";
  sku: SkuId;
  qty: number;
  orderId: OrderId;
  timestamp: number;
}
${genDomainFunctions("CommonType", 10)}
`,

  "src/common/errors.ts": `export class ErpError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export class OutOfStockError extends ErpError {
  constructor(sku: string, requested: number, available: number) {
    super("OUT_OF_STOCK", \`SKU \${sku}: requested \${requested}, available \${available}\`);
  }
}

export class InvalidCouponError extends ErpError {
  constructor(code: string) {
    super("INVALID_COUPON", \`Unknown or expired coupon code: \${code}\`);
  }
}

export class InvoiceNotFoundError extends ErpError {
  constructor(id: string) {
    super("INVOICE_NOT_FOUND", \`Invoice not found: \${id}\`);
  }
}

export class RefundExceedsBalanceError extends ErpError {
  constructor(invoiceId: string, requested: number, refundable: number) {
    super(
      "REFUND_EXCEEDS_BALANCE",
      \`Refund \${requested} exceeds remaining refundable balance \${refundable} on \${invoiceId}\`
    );
  }
}
`,

  "src/pricing/discount-engine.ts": `import { InvalidCouponError } from "../common/errors.ts";
${genDomainFunctions("PricingPre", 16)}

export interface CouponRule {
  code: string;
  kind: "percent" | "flat";
  value: number; // percent (0..100) or flat cents
  minSubtotalCents?: number;
}

export const COUPON_TABLE: Record<string, CouponRule> = {
  SAVE10: { code: "SAVE10", kind: "percent", value: 10, minSubtotalCents: 1000 },
  FLAT500: { code: "FLAT500", kind: "flat", value: 500, minSubtotalCents: 2000 },
  VIP20: { code: "VIP20", kind: "percent", value: 20, minSubtotalCents: 5000 },
};

export class DiscountEngine {
  private readonly rules: Record<string, CouponRule>;

  constructor(rules: Record<string, CouponRule> = COUPON_TABLE) {
    this.rules = rules;
  }

  /**
   * Computes discount in cents for a given coupon code and subtotal.
   * Throws InvalidCouponError if code is unknown or subtotal is below minSubtotalCents.
   */
  applyCoupon(couponCode: string, subtotalCents: number): number {
    const normalized = couponCode.trim().toUpperCase();
    const rule = this.rules[normalized];
    if (!rule) {
      throw new InvalidCouponError(couponCode);
    }
    if (rule.minSubtotalCents && subtotalCents < rule.minSubtotalCents) {
      throw new InvalidCouponError(couponCode);
    }
    if (rule.kind === "percent") {
      return Math.min(subtotalCents, Math.floor((subtotalCents * rule.value) / 100));
    }
    return Math.min(subtotalCents, rule.value);
  }

  computeBulkDiscount(subtotalCents: number, totalQty: number): number {
    if (totalQty >= 50) return Math.floor(subtotalCents * 0.05);
    return 0;
  }
}

${genDomainFunctions("PricingPost", 16)}
`,

  "src/inventory/warehouse-service.ts": `import { OutOfStockError } from "../common/errors.ts";
import type { InventoryAuditEvent, OrderId, SkuId, StockRecord } from "../common/types.ts";
${genDomainFunctions("WarehousePre", 16)}

export class WarehouseService {
  private readonly stock = new Map<SkuId, StockRecord>();
  private readonly auditEvents: InventoryAuditEvent[] = [];

  constructor(initial: StockRecord[] = []) {
    for (const r of initial) {
      this.stock.set(r.sku, { ...r });
    }
  }

  getStock(sku: SkuId): StockRecord | undefined {
    const rec = this.stock.get(sku);
    return rec ? { ...rec } : undefined;
  }

  getAuditLog(): InventoryAuditEvent[] {
    return [...this.auditEvents];
  }

  reserveStock(sku: SkuId, qty: number, orderId: OrderId): void {
    const rec = this.stock.get(sku);
    const avail = rec?.available ?? 0;
    if (!rec || avail < qty) {
      throw new OutOfStockError(sku, qty, avail);
    }
    rec.available -= qty;
    rec.reserved += qty;
    this.auditEvents.push({
      type: "RESERVE",
      sku,
      qty,
      orderId,
      timestamp: Date.now(),
    });
  }

  releaseStock(sku: SkuId, qty: number, orderId: OrderId): void {
    const rec = this.stock.get(sku);
    if (!rec) return;
    const toRelease = Math.min(rec.reserved, qty);
    rec.reserved -= toRelease;
    rec.available += toRelease;
    this.auditEvents.push({
      type: "RELEASE",
      sku,
      qty: toRelease,
      orderId,
      timestamp: Date.now(),
    });
  }
}

${genDomainFunctions("WarehousePost", 16)}
`,

  "src/billing/invoice-service.ts": `import { InvoiceNotFoundError } from "../common/errors.ts";
import type { CustomerId, Invoice, InvoiceId, OrderId } from "../common/types.ts";
${genDomainFunctions("BillingPre", 16)}

export class InvoiceService {
  private readonly invoices = new Map<InvoiceId, Invoice>();
  private seq = 0;

  createInvoice(
    orderId: OrderId,
    customerId: CustomerId,
    subtotalCents: number,
    discountCents = 0
  ): Invoice {
    const totalCents = Math.max(0, subtotalCents - discountCents);
    const inv: Invoice = {
      id: \`inv_\${++this.seq}\`,
      orderId,
      customerId,
      subtotalCents,
      discountCents,
      totalCents,
      refundedCents: 0,
      status: "paid",
      createdAt: Date.now(),
    };
    this.invoices.set(inv.id, inv);
    return { ...inv };
  }

  getInvoice(id: InvoiceId): Invoice | undefined {
    const inv = this.invoices.get(id);
    return inv ? { ...inv } : undefined;
  }

  /**
   * Refunds an amount against an invoice.
   * BUG (intentional for Task L3): does NOT check if amountCents exceeds remaining refundable balance!
   */
  refundInvoice(invoiceId: InvoiceId, amountCents: number): Invoice {
    const inv = this.invoices.get(invoiceId);
    if (!inv) throw new InvoiceNotFoundError(invoiceId);
    inv.refundedCents += amountCents;
    inv.status = inv.refundedCents >= inv.totalCents ? "refunded" : "partially_refunded";
    return { ...inv };
  }
}

${genDomainFunctions("BillingPost", 16)}
`,

  "src/orders/order-service.ts": `import { InvoiceService } from "../billing/invoice-service.ts";
import type { CustomerId, Order, OrderId, OrderLineItem } from "../common/types.ts";
import { WarehouseService } from "../inventory/warehouse-service.ts";
import { DiscountEngine } from "../pricing/discount-engine.ts";
${genDomainFunctions("OrdersPre", 16)}

export class OrderService {
  private readonly orders = new Map<OrderId, Order>();
  private readonly warehouse: WarehouseService;
  private readonly billing: InvoiceService;
  private readonly discounts: DiscountEngine;
  private seq = 0;

  constructor(
    warehouse: WarehouseService,
    billing: InvoiceService,
    discounts = new DiscountEngine()
  ) {
    this.warehouse = warehouse;
    this.billing = billing;
    this.discounts = discounts;
  }

  getOrder(id: OrderId): Order | undefined {
    const o = this.orders.get(id);
    return o ? { ...o } : undefined;
  }

  placeOrder(customerId: CustomerId, items: OrderLineItem[]): Order {
    const orderId = \`ord_\${++this.seq}\`;
    let subtotalCents = 0;
    let totalQty = 0;
    for (const item of items) {
      subtotalCents += item.qty * item.unitPriceCents;
      totalQty += item.qty;
    }

    const discountCents = this.discounts.computeBulkDiscount(subtotalCents, totalQty);

    for (const item of items) {
      this.warehouse.reserveStock(item.sku, item.qty, orderId);
    }

    const invoice = this.billing.createInvoice(orderId, customerId, subtotalCents, discountCents);
    const order: Order = {
      id: orderId,
      customerId,
      items: items.map((i) => ({ ...i })),
      subtotalCents,
      discountCents,
      totalCents: invoice.totalCents,
      status: "confirmed",
      invoiceId: invoice.id,
      createdAt: Date.now(),
    };
    this.orders.set(orderId, order);
    return { ...order };
  }

  /**
   * Cancels an order and refunds its invoice.
   * BUG (intentional for Task L3): does NOT release reserved stock back to WarehouseService!
   */
  cancelOrder(orderId: OrderId, refundCents?: number): Order {
    const order = this.orders.get(orderId);
    if (!order) throw new Error(\`Order not found: \${orderId}\`);
    if (order.invoiceId) {
      this.billing.refundInvoice(order.invoiceId, refundCents ?? order.totalCents);
    }
    order.status = "cancelled";
    return { ...order };
  }
}

${genDomainFunctions("OrdersPost", 16)}
`,

  "src/inventory/fulfillment-worker.ts": `import type { OrderId, SkuId } from "../common/types.ts";
import { WarehouseService } from "./warehouse-service.ts";
${genDomainFunctions("FulfillmentPre", 10)}

export class FulfillmentWorker {
  private readonly warehouse: WarehouseService;

  constructor(warehouse: WarehouseService) {
    this.warehouse = warehouse;
  }

  allocateBatch(entries: Array<{ sku: SkuId; qty: number; orderId: OrderId }>): number {
    let allocated = 0;
    for (const e of entries) {
      this.warehouse.reserveStock(e.sku, e.qty, e.orderId);
      allocated += e.qty;
    }
    return allocated;
  }
}

${genDomainFunctions("FulfillmentPost", 10)}
`,

  "src/inventory/backorder-handler.ts": `import type { OrderId, SkuId } from "../common/types.ts";
import { WarehouseService } from "./warehouse-service.ts";
${genDomainFunctions("BackorderPre", 10)}

export function retryBackorderReservation(
  warehouse: WarehouseService,
  sku: SkuId,
  qty: number,
  orderId: OrderId
): boolean {
  try {
    warehouse.reserveStock(sku, qty, orderId);
    return true;
  } catch {
    return false;
  }
}

${genDomainFunctions("BackorderPost", 10)}
`,

  "src/index.ts": `export * from "./billing/invoice-service.ts";
export * from "./common/errors.ts";
export * from "./common/types.ts";
export * from "./inventory/backorder-handler.ts";
export * from "./inventory/fulfillment-worker.ts";
export * from "./inventory/warehouse-service.ts";
export * from "./orders/order-service.ts";
export * from "./pricing/discount-engine.ts";
`,

  "test/erp.test.ts": `import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { InvoiceService } from "../src/billing/invoice-service.ts";
import { retryBackorderReservation } from "../src/inventory/backorder-handler.ts";
import { FulfillmentWorker } from "../src/inventory/fulfillment-worker.ts";
import { WarehouseService } from "../src/inventory/warehouse-service.ts";
import { OrderService } from "../src/orders/order-service.ts";

describe("Enterprise ERP", () => {
  let warehouse: WarehouseService;
  let billing: InvoiceService;
  let orders: OrderService;

  beforeEach(() => {
    warehouse = new WarehouseService([
      { sku: "WIDGET-1", available: 100, reserved: 0 },
      { sku: "GADGET-2", available: 50, reserved: 0 },
    ]);
    billing = new InvoiceService();
    orders = new OrderService(warehouse, billing);
  });

  test("places order, reserves stock, and creates invoice", () => {
    const order = orders.placeOrder("cust_1", [
      { sku: "WIDGET-1", qty: 2, unitPriceCents: 1500 },
    ]);
    assert.equal(order.totalCents, 3000);
    assert.equal(warehouse.getStock("WIDGET-1")?.available, 98);
    assert.equal(warehouse.getStock("WIDGET-1")?.reserved, 2);
    assert.ok(order.invoiceId);
  });

  test("fulfillment worker allocates batch stock", () => {
    const worker = new FulfillmentWorker(warehouse);
    const total = worker.allocateBatch([
      { sku: "WIDGET-1", qty: 3, orderId: "ord_batch_1" },
    ]);
    assert.equal(total, 3);
    assert.equal(warehouse.getStock("WIDGET-1")?.reserved, 3);
  });

  test("backorder handler retries reservation", () => {
    assert.equal(retryBackorderReservation(warehouse, "GADGET-2", 5, "ord_bo_1"), true);
    assert.equal(warehouse.getStock("GADGET-2")?.reserved, 5);
  });
});
`,
};

// Add 16 extra realistic domain modules so total repo is ~15,000+ LOC across ~26 files
const extraModules = [
  ["src/customers/customer-service.ts", "Customer", 14],
  ["src/customers/loyalty-tiers.ts", "Loyalty", 12],
  ["src/shipping/carrier-adapter.ts", "Carrier", 14],
  ["src/shipping/rate-calculator.ts", "ShippingRate", 12],
  ["src/auth/token-service.ts", "AuthToken", 12],
  ["src/auth/rbac-policy.ts", "RbacPolicy", 12],
  ["src/audit/compliance-log.ts", "Compliance", 12],
  ["src/webhooks/dispatcher.ts", "Webhook", 14],
  ["src/reporting/revenue-report.ts", "Revenue", 14],
  ["src/reporting/cohort-report.ts", "Cohort", 12],
  ["src/notifications/email-sender.ts", "EmailNotif", 12],
  ["src/notifications/sms-sender.ts", "SmsNotif", 10],
  ["src/tax/vat-calculator.ts", "VatTax", 12],
  ["src/tax/us-sales-tax.ts", "SalesTax", 12],
  ["src/catalog/sku-catalog.ts", "Catalog", 14],
  ["src/catalog/bundle-builder.ts", "Bundle", 12],
];

for (const [rel, name, count] of extraModules) {
  files[rel] = genExtraModule(name, count);
}

writeFiles(REPO_DIR, files);

// Verify typecheck & tests
execFileSync(path.join(ROOT, "node_modules", ".bin", "tsc"), ["--noEmit"], {
  cwd: REPO_DIR,
  stdio: "inherit",
});
execFileSync(process.execPath, ["--test", "test/erp.test.ts"], {
  cwd: REPO_DIR,
  stdio: "inherit",
});

// Prepare 6 clean isolated worktrees (3 tasks x 2 arms: Arm A raw vs Arm C layers v2)
const TASKS = ["L1-coupon", "L2-correlation-refactor", "L3-refund-stock-bug"];
const ARMS = ["armA-raw", "armC-layers"];

fs.rmSync(WORKTREES_DIR, { recursive: true, force: true });
for (const t of TASKS) {
  for (const arm of ARMS) {
    const dest = path.join(WORKTREES_DIR, t, arm);
    fs.cpSync(REPO_DIR, dest, { recursive: true });
    fs.symlinkSync(LAYERS_NM, path.join(dest, "node_modules"));
    execFileSync("git", ["init", "-q"], { cwd: dest });
    execFileSync("git", ["config", "user.email", "bench@layers.local"], { cwd: dest });
    execFileSync("git", ["config", "user.name", "Layers Bench"], { cwd: dest });
    execFileSync("git", ["add", "src", "test", "package.json", "tsconfig.json"], { cwd: dest });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: dest });
  }
}

console.log("Prepared large enterprise-erp repo & 6 benchmark worktrees!");
