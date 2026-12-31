# Anonymized Large-Repo Benchmark Diffs (Round 2)

## Task: L1-coupon

### Solution A (typecheck: PASS, tests: PASS)

```diff
diff --git a/src/orders/order-service.ts b/src/orders/order-service.ts
index 50bce70..c67c007 100644
--- a/src/orders/order-service.ts
+++ b/src/orders/order-service.ts
@@ -521,7 +521,7 @@ export class OrderService {
     return o ? { ...o } : undefined;
   }
 
-  placeOrder(customerId: CustomerId, items: OrderLineItem[]): Order {
+  placeOrder(customerId: CustomerId, items: OrderLineItem[], couponCode?: string): Order {
     const orderId = `ord_${++this.seq}`;
     let subtotalCents = 0;
     let totalQty = 0;
@@ -530,7 +530,10 @@ export class OrderService {
       totalQty += item.qty;
     }
 
-    const discountCents = this.discounts.computeBulkDiscount(subtotalCents, totalQty);
+    const bulkDiscountCents = this.discounts.computeBulkDiscount(subtotalCents, totalQty);
+    const couponDiscountCents =
+      couponCode !== undefined ? this.discounts.applyCoupon(couponCode, subtotalCents) : 0;
+    const discountCents = Math.min(subtotalCents, bulkDiscountCents + couponDiscountCents);
 
     for (const item of items) {
       this.warehouse.reserveStock(item.sku, item.qty, orderId);
diff --git a/test/erp.test.ts b/test/erp.test.ts
index d13af52..e060e5d 100644
--- a/test/erp.test.ts
+++ b/test/erp.test.ts
@@ -5,6 +5,7 @@ import { retryBackorderReservation } from "../src/inventory/backorder-handler.ts
 import { FulfillmentWorker } from "../src/inventory/fulfillment-worker.ts";
 import { WarehouseService } from "../src/inventory/warehouse-service.ts";
 import { OrderService } from "../src/orders/order-service.ts";
+import { InvalidCouponError } from "../src/common/errors.ts";
 
 describe("Enterprise ERP", () => {
   let warehouse: WarehouseService;
@@ -30,6 +31,34 @@ describe("Enterprise ERP", () => {
     assert.ok(order.invoiceId);
   });
 
+  test("applies valid SAVE10 coupon to order and invoice", () => {
+    const order = orders.placeOrder(
+      "cust_1",
+      [{ sku: "WIDGET-1", qty: 2, unitPriceCents: 1500 }],
+      "SAVE10"
+    );
+    assert.equal(order.totalCents, 2700);
+    assert.equal(order.discountCents, 300);
+    const invoice = billing.getInvoice(order.invoiceId!);
+    assert.ok(invoice);
+    assert.equal(invoice.discountCents, 300);
+    assert.equal(invoice.totalCents, 2700);
+  });
+
+  test("throws InvalidCouponError and does not reserve stock for invalid coupon", () => {
+    assert.throws(
+      () =>
+        orders.placeOrder(
+          "cust_1",
+          [{ sku: "WIDGET-1", qty: 2, unitPriceCents: 1500 }],
+          "INVALID"
+        ),
+      InvalidCouponError
+    );
+    assert.equal(warehouse.getStock("WIDGET-1")?.available, 100);
+    assert.equal(warehouse.getStock("WIDGET-1")?.reserved, 0);
+  });
+
   test("fulfillment worker allocates batch stock", () => {
     const worker = new FulfillmentWorker(warehouse);
     const total = worker.allocateBatch([
```

### Solution B (typecheck: PASS, tests: PASS)

```diff
diff --git a/src/orders/order-service.ts b/src/orders/order-service.ts
index 50bce70..551ffde 100644
--- a/src/orders/order-service.ts
+++ b/src/orders/order-service.ts
@@ -521,7 +521,7 @@ export class OrderService {
     return o ? { ...o } : undefined;
   }
 
-  placeOrder(customerId: CustomerId, items: OrderLineItem[]): Order {
+  placeOrder(customerId: CustomerId, items: OrderLineItem[], couponCode?: string): Order {
     const orderId = `ord_${++this.seq}`;
     let subtotalCents = 0;
     let totalQty = 0;
@@ -530,7 +530,12 @@ export class OrderService {
       totalQty += item.qty;
     }
 
-    const discountCents = this.discounts.computeBulkDiscount(subtotalCents, totalQty);
+    const bulkDiscountCents = this.discounts.computeBulkDiscount(subtotalCents, totalQty);
+    const couponDiscountCents =
+      couponCode !== undefined
+        ? this.discounts.applyCoupon(couponCode, subtotalCents)
+        : 0;
+    const discountCents = Math.min(subtotalCents, bulkDiscountCents + couponDiscountCents);
 
     for (const item of items) {
       this.warehouse.reserveStock(item.sku, item.qty, orderId);
diff --git a/test/erp.test.ts b/test/erp.test.ts
index d13af52..1185fc7 100644
--- a/test/erp.test.ts
+++ b/test/erp.test.ts
@@ -1,6 +1,7 @@
 import assert from "node:assert/strict";
 import { beforeEach, describe, test } from "node:test";
 import { InvoiceService } from "../src/billing/invoice-service.ts";
+import { InvalidCouponError } from "../src/common/errors.ts";
 import { retryBackorderReservation } from "../src/inventory/backorder-handler.ts";
 import { FulfillmentWorker } from "../src/inventory/fulfillment-worker.ts";
 import { WarehouseService } from "../src/inventory/warehouse-service.ts";
@@ -43,4 +44,34 @@ describe("Enterprise ERP", () => {
     assert.equal(retryBackorderReservation(warehouse, "GADGET-2", 5, "ord_bo_1"), true);
     assert.equal(warehouse.getStock("GADGET-2")?.reserved, 5);
   });
+
+  test("valid SAVE10 coupon reduces order.totalCents and invoice.discountCents by 10%", () => {
+    const order = orders.placeOrder(
+      "cust_1",
+      [{ sku: "WIDGET-1", qty: 2, unitPriceCents: 1500 }],
+      "SAVE10"
+    );
+    assert.equal(order.subtotalCents, 3000);
+    assert.equal(order.discountCents, 300);
+    assert.equal(order.totalCents, 2700);
+    assert.ok(order.invoiceId);
+    const invoice = billing.getInvoice(order.invoiceId);
+    assert.ok(invoice);
+    assert.equal(invoice.discountCents, 300);
+    assert.equal(invoice.totalCents, 2700);
+  });
+
+  test("invalid coupon throws InvalidCouponError and does not reserve stock", () => {
+    assert.throws(
+      () =>
+        orders.placeOrder(
+          "cust_1",
+          [{ sku: "WIDGET-1", qty: 2, unitPriceCents: 1500 }],
+          "BADCODE"
+        ),
+      InvalidCouponError
+    );
+    assert.equal(warehouse.getStock("WIDGET-1")?.available, 100);
+    assert.equal(warehouse.getStock("WIDGET-1")?.reserved, 0);
+  });
 });
```

## Task: L2-correlation-refactor

### Solution A (typecheck: PASS, tests: PASS)

```diff
diff --git a/src/common/types.ts b/src/common/types.ts
index fa586ee..ab9185c 100644
--- a/src/common/types.ts
+++ b/src/common/types.ts
@@ -46,6 +46,7 @@ export interface InventoryAuditEvent {
   sku: SkuId;
   qty: number;
   orderId: OrderId;
+  correlationId: string;
   timestamp: number;
 }
 
diff --git a/src/inventory/backorder-handler.ts b/src/inventory/backorder-handler.ts
index 63f24bf..405b39b 100644
--- a/src/inventory/backorder-handler.ts
+++ b/src/inventory/backorder-handler.ts
@@ -315,10 +315,11 @@ export function retryBackorderReservation(
   warehouse: WarehouseService,
   sku: SkuId,
   qty: number,
-  orderId: OrderId
+  orderId: OrderId,
+  correlationId: string = orderId
 ): boolean {
   try {
-    warehouse.reserveStock(sku, qty, orderId);
+    warehouse.reserveStock(sku, qty, orderId, correlationId);
     return true;
   } catch {
     return false;
diff --git a/src/inventory/fulfillment-worker.ts b/src/inventory/fulfillment-worker.ts
index f99b5c7..635bfbd 100644
--- a/src/inventory/fulfillment-worker.ts
+++ b/src/inventory/fulfillment-worker.ts
@@ -318,10 +318,13 @@ export class FulfillmentWorker {
     this.warehouse = warehouse;
   }
 
-  allocateBatch(entries: Array<{ sku: SkuId; qty: number; orderId: OrderId }>): number {
+  allocateBatch(
+    entries: Array<{ sku: SkuId; qty: number; orderId: OrderId; correlationId?: string }>,
+    correlationId?: string
+  ): number {
     let allocated = 0;
     for (const e of entries) {
-      this.warehouse.reserveStock(e.sku, e.qty, e.orderId);
+      this.warehouse.reserveStock(e.sku, e.qty, e.orderId, e.correlationId ?? correlationId ?? e.orderId);
       allocated += e.qty;
     }
     return allocated;
diff --git a/src/inventory/warehouse-service.ts b/src/inventory/warehouse-service.ts
index 3c0d576..55783bf 100644
--- a/src/inventory/warehouse-service.ts
+++ b/src/inventory/warehouse-service.ts
@@ -516,7 +516,7 @@ export class WarehouseService {
     return [...this.auditEvents];
   }
 
-  reserveStock(sku: SkuId, qty: number, orderId: OrderId): void {
+  reserveStock(sku: SkuId, qty: number, orderId: OrderId, correlationId: string): void {
     const rec = this.stock.get(sku);
     const avail = rec?.available ?? 0;
     if (!rec || avail < qty) {
@@ -529,11 +529,12 @@ export class WarehouseService {
       sku,
       qty,
       orderId,
+      correlationId,
       timestamp: Date.now(),
     });
   }
 
-  releaseStock(sku: SkuId, qty: number, orderId: OrderId): void {
+  releaseStock(sku: SkuId, qty: number, orderId: OrderId, correlationId = "release"): void {
     const rec = this.stock.get(sku);
     if (!rec) return;
     const toRelease = Math.min(rec.reserved, qty);
@@ -544,6 +545,7 @@ export class WarehouseService {
       sku,
       qty: toRelease,
       orderId,
+      correlationId,
       timestamp: Date.now(),
     });
   }
diff --git a/src/orders/order-service.ts b/src/orders/order-service.ts
index 50bce70..41f2ff1 100644
--- a/src/orders/order-service.ts
+++ b/src/orders/order-service.ts
@@ -521,8 +521,9 @@ export class OrderService {
     return o ? { ...o } : undefined;
   }
 
-  placeOrder(customerId: CustomerId, items: OrderLineItem[]): Order {
+  placeOrder(customerId: CustomerId, items: OrderLineItem[], correlationId?: string): Order {
     const orderId = `ord_${++this.seq}`;
+    const corrId = correlationId ?? orderId;
     let subtotalCents = 0;
     let totalQty = 0;
     for (const item of items) {
@@ -533,7 +534,7 @@ export class OrderService {
     const discountCents = this.discounts.computeBulkDiscount(subtotalCents, totalQty);
 
     for (const item of items) {
-      this.warehouse.reserveStock(item.sku, item.qty, orderId);
+      this.warehouse.reserveStock(item.sku, item.qty, orderId, corrId);
     }
 
     const invoice = this.billing.createInvoice(orderId, customerId, subtotalCents, discountCents);
diff --git a/test/erp.test.ts b/test/erp.test.ts
index d13af52..f90f9cc 100644
--- a/test/erp.test.ts
+++ b/test/erp.test.ts
@@ -21,26 +21,36 @@ describe("Enterprise ERP", () => {
   });
 
   test("places order, reserves stock, and creates invoice", () => {
-    const order = orders.placeOrder("cust_1", [
-      { sku: "WIDGET-1", qty: 2, unitPriceCents: 1500 },
-    ]);
+    const order = orders.placeOrder(
+      "cust_1",
+      [{ sku: "WIDGET-1", qty: 2, unitPriceCents: 1500 }],
+      "corr_order_1"
+    );
     assert.equal(order.totalCents, 3000);
     assert.equal(warehouse.getStock("WIDGET-1")?.available, 98);
     assert.equal(warehouse.getStock("WIDGET-1")?.reserved, 2);
     assert.ok(order.invoiceId);
+    const audit = warehouse.getAuditLog();
+    assert.equal(audit.length, 1);
+    assert.equal(audit[0]?.correlationId, "corr_order_1");
   });
 
   test("fulfillment worker allocates batch stock", () => {
     const worker = new FulfillmentWorker(warehouse);
     const total = worker.allocateBatch([
-      { sku: "WIDGET-1", qty: 3, orderId: "ord_batch_1" },
+      { sku: "WIDGET-1", qty: 3, orderId: "ord_batch_1", correlationId: "corr_batch_1" },
     ]);
     assert.equal(total, 3);
     assert.equal(warehouse.getStock("WIDGET-1")?.reserved, 3);
+    assert.equal(warehouse.getAuditLog()[0]?.correlationId, "corr_batch_1");
   });
 
   test("backorder handler retries reservation", () => {
-    assert.equal(retryBackorderReservation(warehouse, "GADGET-2", 5, "ord_bo_1"), true);
+    assert.equal(
+      retryBackorderReservation(warehouse, "GADGET-2", 5, "ord_bo_1", "corr_bo_1"),
+      true
+    );
     assert.equal(warehouse.getStock("GADGET-2")?.reserved, 5);
+    assert.equal(warehouse.getAuditLog()[0]?.correlationId, "corr_bo_1");
   });
 });
```

### Solution B (typecheck: PASS, tests: PASS)

```diff
diff --git a/src/common/types.ts b/src/common/types.ts
index fa586ee..ab9185c 100644
--- a/src/common/types.ts
+++ b/src/common/types.ts
@@ -46,6 +46,7 @@ export interface InventoryAuditEvent {
   sku: SkuId;
   qty: number;
   orderId: OrderId;
+  correlationId: string;
   timestamp: number;
 }
 
diff --git a/src/inventory/backorder-handler.ts b/src/inventory/backorder-handler.ts
index 63f24bf..039523b 100644
--- a/src/inventory/backorder-handler.ts
+++ b/src/inventory/backorder-handler.ts
@@ -315,10 +315,11 @@ export function retryBackorderReservation(
   warehouse: WarehouseService,
   sku: SkuId,
   qty: number,
-  orderId: OrderId
+  orderId: OrderId,
+  correlationId: string
 ): boolean {
   try {
-    warehouse.reserveStock(sku, qty, orderId);
+    warehouse.reserveStock(sku, qty, orderId, correlationId);
     return true;
   } catch {
     return false;
diff --git a/src/inventory/fulfillment-worker.ts b/src/inventory/fulfillment-worker.ts
index f99b5c7..1b641e8 100644
--- a/src/inventory/fulfillment-worker.ts
+++ b/src/inventory/fulfillment-worker.ts
@@ -318,10 +318,10 @@ export class FulfillmentWorker {
     this.warehouse = warehouse;
   }
 
-  allocateBatch(entries: Array<{ sku: SkuId; qty: number; orderId: OrderId }>): number {
+  allocateBatch(entries: Array<{ sku: SkuId; qty: number; orderId: OrderId }>, correlationId: string): number {
     let allocated = 0;
     for (const e of entries) {
-      this.warehouse.reserveStock(e.sku, e.qty, e.orderId);
+      this.warehouse.reserveStock(e.sku, e.qty, e.orderId, correlationId);
       allocated += e.qty;
     }
     return allocated;
diff --git a/src/inventory/warehouse-service.ts b/src/inventory/warehouse-service.ts
index 3c0d576..fb82c97 100644
--- a/src/inventory/warehouse-service.ts
+++ b/src/inventory/warehouse-service.ts
@@ -516,7 +516,7 @@ export class WarehouseService {
     return [...this.auditEvents];
   }
 
-  reserveStock(sku: SkuId, qty: number, orderId: OrderId): void {
+  reserveStock(sku: SkuId, qty: number, orderId: OrderId, correlationId: string): void {
     const rec = this.stock.get(sku);
     const avail = rec?.available ?? 0;
     if (!rec || avail < qty) {
@@ -529,6 +529,7 @@ export class WarehouseService {
       sku,
       qty,
       orderId,
+      correlationId,
       timestamp: Date.now(),
     });
   }
@@ -544,6 +545,7 @@ export class WarehouseService {
       sku,
       qty: toRelease,
       orderId,
+      correlationId: "release",
       timestamp: Date.now(),
     });
   }
diff --git a/src/orders/order-service.ts b/src/orders/order-service.ts
index 50bce70..006b1fd 100644
--- a/src/orders/order-service.ts
+++ b/src/orders/order-service.ts
@@ -521,7 +521,7 @@ export class OrderService {
     return o ? { ...o } : undefined;
   }
 
-  placeOrder(customerId: CustomerId, items: OrderLineItem[]): Order {
+  placeOrder(customerId: CustomerId, items: OrderLineItem[], correlationId: string): Order {
     const orderId = `ord_${++this.seq}`;
     let subtotalCents = 0;
     let totalQty = 0;
@@ -533,7 +533,7 @@ export class OrderService {
     const discountCents = this.discounts.computeBulkDiscount(subtotalCents, totalQty);
 
     for (const item of items) {
-      this.warehouse.reserveStock(item.sku, item.qty, orderId);
+      this.warehouse.reserveStock(item.sku, item.qty, orderId, correlationId);
     }
 
     const invoice = this.billing.createInvoice(orderId, customerId, subtotalCents, discountCents);
diff --git a/test/erp.test.ts b/test/erp.test.ts
index d13af52..4515aa5 100644
--- a/test/erp.test.ts
+++ b/test/erp.test.ts
@@ -23,24 +23,27 @@ describe("Enterprise ERP", () => {
   test("places order, reserves stock, and creates invoice", () => {
     const order = orders.placeOrder("cust_1", [
       { sku: "WIDGET-1", qty: 2, unitPriceCents: 1500 },
-    ]);
+    ], "corr_order_1");
     assert.equal(order.totalCents, 3000);
     assert.equal(warehouse.getStock("WIDGET-1")?.available, 98);
     assert.equal(warehouse.getStock("WIDGET-1")?.reserved, 2);
     assert.ok(order.invoiceId);
+    assert.equal(warehouse.getAuditLog()[0]?.correlationId, "corr_order_1");
   });
 
   test("fulfillment worker allocates batch stock", () => {
     const worker = new FulfillmentWorker(warehouse);
     const total = worker.allocateBatch([
       { sku: "WIDGET-1", qty: 3, orderId: "ord_batch_1" },
-    ]);
+    ], "corr_batch_1");
     assert.equal(total, 3);
     assert.equal(warehouse.getStock("WIDGET-1")?.reserved, 3);
+    assert.equal(warehouse.getAuditLog()[0]?.correlationId, "corr_batch_1");
   });
 
   test("backorder handler retries reservation", () => {
-    assert.equal(retryBackorderReservation(warehouse, "GADGET-2", 5, "ord_bo_1"), true);
+    assert.equal(retryBackorderReservation(warehouse, "GADGET-2", 5, "ord_bo_1", "corr_bo_1"), true);
     assert.equal(warehouse.getStock("GADGET-2")?.reserved, 5);
+    assert.equal(warehouse.getAuditLog()[0]?.correlationId, "corr_bo_1");
   });
 });
```

## Task: L3-refund-stock-bug

### Solution A (typecheck: PASS, tests: PASS)

```diff
diff --git a/src/billing/invoice-service.ts b/src/billing/invoice-service.ts
index 9fbf12d..4619f97 100644
--- a/src/billing/invoice-service.ts
+++ b/src/billing/invoice-service.ts
@@ -1,4 +1,4 @@
-import { InvoiceNotFoundError } from "../common/errors.ts";
+import { InvoiceNotFoundError, RefundExceedsBalanceError } from "../common/errors.ts";
 import type { CustomerId, Invoice, InvoiceId, OrderId } from "../common/types.ts";
 
 export interface BillingPreMetricRow1 {
@@ -533,8 +533,15 @@ export class InvoiceService {
    * BUG (intentional for Task L3): does NOT check if amountCents exceeds remaining refundable balance!
    */
   refundInvoice(invoiceId: InvoiceId, amountCents: number): Invoice {
+    if (amountCents <= 0) {
+      throw new Error("Refund amount must be positive");
+    }
     const inv = this.invoices.get(invoiceId);
     if (!inv) throw new InvoiceNotFoundError(invoiceId);
+    const refundable = inv.totalCents - inv.refundedCents;
+    if (amountCents > refundable) {
+      throw new RefundExceedsBalanceError(invoiceId, amountCents, refundable);
+    }
     inv.refundedCents += amountCents;
     inv.status = inv.refundedCents >= inv.totalCents ? "refunded" : "partially_refunded";
     return { ...inv };
diff --git a/src/orders/order-service.ts b/src/orders/order-service.ts
index 50bce70..d6de412 100644
--- a/src/orders/order-service.ts
+++ b/src/orders/order-service.ts
@@ -559,10 +559,15 @@ export class OrderService {
   cancelOrder(orderId: OrderId, refundCents?: number): Order {
     const order = this.orders.get(orderId);
     if (!order) throw new Error(`Order not found: ${orderId}`);
-    if (order.invoiceId) {
-      this.billing.refundInvoice(order.invoiceId, refundCents ?? order.totalCents);
+    if (order.status !== "cancelled") {
+      if (order.invoiceId) {
+        this.billing.refundInvoice(order.invoiceId, refundCents ?? order.totalCents);
+      }
+      for (const item of order.items) {
+        this.warehouse.releaseStock(item.sku, item.qty, order.id);
+      }
+      order.status = "cancelled";
     }
-    order.status = "cancelled";
     return { ...order };
   }
 }
diff --git a/test/erp.test.ts b/test/erp.test.ts
index d13af52..4833946 100644
--- a/test/erp.test.ts
+++ b/test/erp.test.ts
@@ -5,6 +5,7 @@ import { retryBackorderReservation } from "../src/inventory/backorder-handler.ts
 import { FulfillmentWorker } from "../src/inventory/fulfillment-worker.ts";
 import { WarehouseService } from "../src/inventory/warehouse-service.ts";
 import { OrderService } from "../src/orders/order-service.ts";
+import { RefundExceedsBalanceError } from "../src/common/errors.ts";
 
 describe("Enterprise ERP", () => {
   let warehouse: WarehouseService;
@@ -43,4 +44,41 @@ describe("Enterprise ERP", () => {
     assert.equal(retryBackorderReservation(warehouse, "GADGET-2", 5, "ord_bo_1"), true);
     assert.equal(warehouse.getStock("GADGET-2")?.reserved, 5);
   });
+
+  test("cancelOrder refunds invoice and releases reserved stock back to available", () => {
+    const order = orders.placeOrder("cust_1", [
+      { sku: "WIDGET-1", qty: 4, unitPriceCents: 1000 },
+      { sku: "GADGET-2", qty: 3, unitPriceCents: 2000 },
+    ]);
+    assert.equal(warehouse.getStock("WIDGET-1")?.available, 96);
+    assert.equal(warehouse.getStock("WIDGET-1")?.reserved, 4);
+    assert.equal(warehouse.getStock("GADGET-2")?.available, 47);
+    assert.equal(warehouse.getStock("GADGET-2")?.reserved, 3);
+
+    const cancelled = orders.cancelOrder(order.id);
+    assert.equal(cancelled.status, "cancelled");
+    assert.equal(warehouse.getStock("WIDGET-1")?.available, 100);
+    assert.equal(warehouse.getStock("WIDGET-1")?.reserved, 0);
+    assert.equal(warehouse.getStock("GADGET-2")?.available, 50);
+    assert.equal(warehouse.getStock("GADGET-2")?.reserved, 0);
+
+    const invoice = billing.getInvoice(order.invoiceId!);
+    assert.equal(invoice?.refundedCents, 10000);
+    assert.equal(invoice?.status, "refunded");
+  });
+
+  test("over-refunding an invoice throws RefundExceedsBalanceError without modifying refundedCents", () => {
+    const order = orders.placeOrder("cust_1", [
+      { sku: "WIDGET-1", qty: 2, unitPriceCents: 1500 },
+    ]);
+    const invoiceId = order.invoiceId!;
+    billing.refundInvoice(invoiceId, 1000);
+    assert.throws(
+      () => billing.refundInvoice(invoiceId, 2500),
+      RefundExceedsBalanceError
+    );
+    const invoice = billing.getInvoice(invoiceId);
+    assert.equal(invoice?.refundedCents, 1000);
+    assert.equal(invoice?.status, "partially_refunded");
+  });
 });
```

### Solution B (typecheck: PASS, tests: PASS)

```diff
diff --git a/src/billing/invoice-service.ts b/src/billing/invoice-service.ts
index 9fbf12d..35b9e59 100644
--- a/src/billing/invoice-service.ts
+++ b/src/billing/invoice-service.ts
@@ -1,4 +1,4 @@
-import { InvoiceNotFoundError } from "../common/errors.ts";
+import { InvoiceNotFoundError, RefundExceedsBalanceError } from "../common/errors.ts";
 import type { CustomerId, Invoice, InvoiceId, OrderId } from "../common/types.ts";
 
 export interface BillingPreMetricRow1 {
@@ -530,11 +530,17 @@ export class InvoiceService {
 
   /**
    * Refunds an amount against an invoice.
-   * BUG (intentional for Task L3): does NOT check if amountCents exceeds remaining refundable balance!
    */
   refundInvoice(invoiceId: InvoiceId, amountCents: number): Invoice {
     const inv = this.invoices.get(invoiceId);
     if (!inv) throw new InvoiceNotFoundError(invoiceId);
+    if (amountCents <= 0) {
+      throw new Error(`Refund amount must be positive: ${amountCents}`);
+    }
+    const refundable = inv.totalCents - inv.refundedCents;
+    if (amountCents > refundable) {
+      throw new RefundExceedsBalanceError(invoiceId, amountCents, refundable);
+    }
     inv.refundedCents += amountCents;
     inv.status = inv.refundedCents >= inv.totalCents ? "refunded" : "partially_refunded";
     return { ...inv };
diff --git a/src/orders/order-service.ts b/src/orders/order-service.ts
index 50bce70..8279726 100644
--- a/src/orders/order-service.ts
+++ b/src/orders/order-service.ts
@@ -553,15 +553,20 @@ export class OrderService {
   }
 
   /**
-   * Cancels an order and refunds its invoice.
-   * BUG (intentional for Task L3): does NOT release reserved stock back to WarehouseService!
+   * Cancels an order, refunds its invoice, and releases reserved stock.
    */
   cancelOrder(orderId: OrderId, refundCents?: number): Order {
     const order = this.orders.get(orderId);
     if (!order) throw new Error(`Order not found: ${orderId}`);
+    if (order.status === "cancelled") {
+      return { ...order };
+    }
     if (order.invoiceId) {
       this.billing.refundInvoice(order.invoiceId, refundCents ?? order.totalCents);
     }
+    for (const item of order.items) {
+      this.warehouse.releaseStock(item.sku, item.qty, order.id);
+    }
     order.status = "cancelled";
     return { ...order };
   }
diff --git a/test/erp.test.ts b/test/erp.test.ts
index d13af52..47c28b5 100644
--- a/test/erp.test.ts
+++ b/test/erp.test.ts
@@ -1,6 +1,7 @@
 import assert from "node:assert/strict";
 import { beforeEach, describe, test } from "node:test";
 import { InvoiceService } from "../src/billing/invoice-service.ts";
+import { RefundExceedsBalanceError } from "../src/common/errors.ts";
 import { retryBackorderReservation } from "../src/inventory/backorder-handler.ts";
 import { FulfillmentWorker } from "../src/inventory/fulfillment-worker.ts";
 import { WarehouseService } from "../src/inventory/warehouse-service.ts";
@@ -43,4 +44,39 @@ describe("Enterprise ERP", () => {
     assert.equal(retryBackorderReservation(warehouse, "GADGET-2", 5, "ord_bo_1"), true);
     assert.equal(warehouse.getStock("GADGET-2")?.reserved, 5);
   });
+
+  test("cancelOrder refunds invoice and releases reserved stock", () => {
+    const order = orders.placeOrder("cust_1", [
+      { sku: "WIDGET-1", qty: 4, unitPriceCents: 1500 },
+      { sku: "GADGET-2", qty: 2, unitPriceCents: 2500 },
+    ]);
+    assert.equal(warehouse.getStock("WIDGET-1")?.available, 96);
+    assert.equal(warehouse.getStock("WIDGET-1")?.reserved, 4);
+    assert.equal(warehouse.getStock("GADGET-2")?.available, 48);
+    assert.equal(warehouse.getStock("GADGET-2")?.reserved, 2);
+
+    const cancelled = orders.cancelOrder(order.id);
+    assert.equal(cancelled.status, "cancelled");
+    assert.equal(warehouse.getStock("WIDGET-1")?.available, 100);
+    assert.equal(warehouse.getStock("WIDGET-1")?.reserved, 0);
+    assert.equal(warehouse.getStock("GADGET-2")?.available, 50);
+    assert.equal(warehouse.getStock("GADGET-2")?.reserved, 0);
+
+    const invoice = billing.getInvoice(order.invoiceId!);
+    assert.equal(invoice?.status, "refunded");
+    assert.equal(invoice?.refundedCents, order.totalCents);
+  });
+
+  test("over-refunding invoice throws RefundExceedsBalanceError without modifying refundedCents", () => {
+    const inv = billing.createInvoice("ord_1", "cust_1", 5000);
+    billing.refundInvoice(inv.id, 2000);
+    assert.equal(billing.getInvoice(inv.id)?.refundedCents, 2000);
+
+    assert.throws(
+      () => billing.refundInvoice(inv.id, 3001),
+      (err: unknown) => err instanceof RefundExceedsBalanceError
+    );
+    assert.equal(billing.getInvoice(inv.id)?.refundedCents, 2000);
+    assert.equal(billing.getInvoice(inv.id)?.status, "partially_refunded");
+  });
 });
```
