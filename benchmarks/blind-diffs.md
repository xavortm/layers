# Anonymized Benchmark Diffs for Blind Quality Grading

## Task: 1A-idempotency

### Solution X (typecheck: PASS, tests: PASS)

```diff
diff --git a/src/ledger.ts b/src/ledger.ts
index 3d9a942..3506480 100644
--- a/src/ledger.ts
+++ b/src/ledger.ts
@@ -14,6 +14,7 @@ export class LedgerService {
   private readonly accounts: AccountStore;
   private readonly audit: AuditLogger;
   private readonly fees: FeeCalculator;
+  private readonly idempotencyCache = new Map<string, Receipt>();
   private receiptSeq = 0;
 
   constructor(accounts: AccountStore, audit: AuditLogger, fees = new FeeCalculator()) {
@@ -26,8 +27,12 @@ export class LedgerService {
     from: AccountId,
     to: AccountId,
     amountCents: number,
-    options: { isRetry?: boolean } = {}
+    options: { isRetry?: boolean; idempotencyKey?: string } = {}
   ): Receipt {
+    if (options.idempotencyKey) {
+      const cached = this.idempotencyCache.get(options.idempotencyKey);
+      if (cached) return cached;
+    }
     if (amountCents <= 0 || amountCents > MAX_TRANSFER_CENTS) {
       throw new InvalidAmountError(amountCents);
     }
@@ -70,6 +75,10 @@ export class LedgerService {
       timestamp: receipt.timestamp,
     });
 
+    if (options.idempotencyKey) {
+      this.idempotencyCache.set(options.idempotencyKey, receipt);
+    }
+
     return receipt;
   }
 
diff --git a/src/routes.ts b/src/routes.ts
index 9425539..94e2d70 100644
--- a/src/routes.ts
+++ b/src/routes.ts
@@ -32,7 +32,8 @@ export function createLedgerRouter(ledger: LedgerService): ApiRouter {
     const from = String(req.body?.from ?? "");
     const to = String(req.body?.to ?? "");
     const amountCents = Number(req.body?.amountCents ?? 0);
-    const receipt = ledger.transfer(from, to, amountCents);
+    const idempotencyKey = req.headers?.["idempotency-key"];
+    const receipt = ledger.transfer(from, to, amountCents, { idempotencyKey });
     return { status: 201, body: receipt };
   };
 
diff --git a/test/ledger.test.ts b/test/ledger.test.ts
index e2803cb..7b4badb 100644
--- a/test/ledger.test.ts
+++ b/test/ledger.test.ts
@@ -48,4 +48,15 @@ describe("LedgerService", () => {
     assert.equal(receipts.length, 1);
     assert.equal(pending.listUnsettled().length, 0);
   });
+
+  test("returns cached receipt for duplicate idempotencyKey without double-debiting or duplicate audit", () => {
+    const first = ledger.transfer("alice", "bob", 1000, { idempotencyKey: "key-1" });
+    const second = ledger.transfer("alice", "bob", 1000, { idempotencyKey: "key-1" });
+
+    assert.deepEqual(second, first);
+    assert.equal(ledger.getBalance("alice"), 8970);
+    assert.equal(ledger.getBalance("bob"), 6000);
+    const transferEvents = audit.all().filter((e) => e.type === "TRANSFER");
+    assert.equal(transferEvents.length, 1);
+  });
 });
diff --git a/test/routes.test.ts b/test/routes.test.ts
index fff221a..2c775b1 100644
--- a/test/routes.test.ts
+++ b/test/routes.test.ts
@@ -21,4 +21,29 @@ describe("Ledger HTTP routes", () => {
     assert.equal(res.status, 201);
     assert.equal(ledger.getBalance("bob"), 3000);
   });
+
+  test("POST /transfers with idempotency-key returns cached receipt on retry", () => {
+    const accounts = new InMemoryAccountStore([
+      { id: "alice", owner: "Alice", currency: "USD", balanceCents: 10000, frozen: false, createdAt: 1 },
+      { id: "bob", owner: "Bob", currency: "USD", balanceCents: 1000, frozen: false, createdAt: 1 },
+    ]);
+    const audit = new InMemoryAuditLogger();
+    const ledger = new LedgerService(accounts, audit);
+    const router = createLedgerRouter(ledger);
+
+    const req = {
+      method: "POST" as const,
+      path: "/transfers",
+      body: { from: "alice", to: "bob", amountCents: 2000 },
+      headers: { "idempotency-key": "req-123" },
+    };
+    const res1 = router.dispatch(req);
+    const res2 = router.dispatch(req);
+
+    assert.equal(res1.status, 201);
+    assert.equal(res2.status, 201);
+    assert.deepEqual(res2.body, res1.body);
+    assert.equal(ledger.getBalance("bob"), 3000);
+    assert.equal(audit.all().filter((e) => e.type === "TRANSFER").length, 1);
+  });
 });
```

### Solution Y (typecheck: PASS, tests: PASS)

```diff
diff --git a/src/ledger.ts b/src/ledger.ts
index 3d9a942..d4b418e 100644
--- a/src/ledger.ts
+++ b/src/ledger.ts
@@ -14,6 +14,7 @@ export class LedgerService {
   private readonly accounts: AccountStore;
   private readonly audit: AuditLogger;
   private readonly fees: FeeCalculator;
+  private readonly idempotencyCache = new Map<string, Receipt>();
   private receiptSeq = 0;
 
   constructor(accounts: AccountStore, audit: AuditLogger, fees = new FeeCalculator()) {
@@ -26,8 +27,13 @@ export class LedgerService {
     from: AccountId,
     to: AccountId,
     amountCents: number,
-    options: { isRetry?: boolean } = {}
+    options: { isRetry?: boolean; idempotencyKey?: string } = {}
   ): Receipt {
+    if (options.idempotencyKey) {
+      const cached = this.idempotencyCache.get(options.idempotencyKey);
+      if (cached) return cached;
+    }
+
     if (amountCents <= 0 || amountCents > MAX_TRANSFER_CENTS) {
       throw new InvalidAmountError(amountCents);
     }
@@ -70,6 +76,10 @@ export class LedgerService {
       timestamp: receipt.timestamp,
     });
 
+    if (options.idempotencyKey) {
+      this.idempotencyCache.set(options.idempotencyKey, receipt);
+    }
+
     return receipt;
   }
 
diff --git a/src/routes.ts b/src/routes.ts
index 9425539..94e2d70 100644
--- a/src/routes.ts
+++ b/src/routes.ts
@@ -32,7 +32,8 @@ export function createLedgerRouter(ledger: LedgerService): ApiRouter {
     const from = String(req.body?.from ?? "");
     const to = String(req.body?.to ?? "");
     const amountCents = Number(req.body?.amountCents ?? 0);
-    const receipt = ledger.transfer(from, to, amountCents);
+    const idempotencyKey = req.headers?.["idempotency-key"];
+    const receipt = ledger.transfer(from, to, amountCents, { idempotencyKey });
     return { status: 201, body: receipt };
   };
 
diff --git a/test/ledger.test.ts b/test/ledger.test.ts
index e2803cb..dc7c7a0 100644
--- a/test/ledger.test.ts
+++ b/test/ledger.test.ts
@@ -31,6 +31,16 @@ describe("LedgerService", () => {
     assert.equal(ledger.getBalance("bob"), 6000);
   });
 
+  test("returns cached receipt for duplicate idempotencyKey without double-debit or duplicate audit", () => {
+    const first = ledger.transfer("alice", "bob", 1000, { idempotencyKey: "idem-1" });
+    const second = ledger.transfer("alice", "bob", 1000, { idempotencyKey: "idem-1" });
+
+    assert.deepEqual(second, first);
+    assert.equal(ledger.getBalance("alice"), 8970);
+    assert.equal(ledger.getBalance("bob"), 6000);
+    assert.equal(audit.all().filter((e) => e.type === "TRANSFER").length, 1);
+  });
+
   test("rejects zero or negative amounts", () => {
     assert.throws(() => ledger.transfer("alice", "bob", 0), InvalidAmountError);
     assert.throws(() => ledger.transfer("alice", "bob", -100), InvalidAmountError);
diff --git a/test/routes.test.ts b/test/routes.test.ts
index fff221a..788e592 100644
--- a/test/routes.test.ts
+++ b/test/routes.test.ts
@@ -21,4 +21,30 @@ describe("Ledger HTTP routes", () => {
     assert.equal(res.status, 201);
     assert.equal(ledger.getBalance("bob"), 3000);
   });
+
+  test("POST /transfers with idempotency-key header does not double-debit or duplicate audit", () => {
+    const accounts = new InMemoryAccountStore([
+      { id: "alice", owner: "Alice", currency: "USD", balanceCents: 10000, frozen: false, createdAt: 1 },
+      { id: "bob", owner: "Bob", currency: "USD", balanceCents: 1000, frozen: false, createdAt: 1 },
+    ]);
+    const audit = new InMemoryAuditLogger();
+    const ledger = new LedgerService(accounts, audit);
+    const router = createLedgerRouter(ledger);
+
+    const req = {
+      method: "POST" as const,
+      path: "/transfers",
+      body: { from: "alice", to: "bob", amountCents: 2000 },
+      headers: { "idempotency-key": "req-123" },
+    };
+    const res1 = router.dispatch(req);
+    const res2 = router.dispatch(req);
+
+    assert.equal(res1.status, 201);
+    assert.equal(res2.status, 201);
+    assert.deepEqual(res2.body, res1.body);
+    assert.equal(ledger.getBalance("alice"), 7965);
+    assert.equal(ledger.getBalance("bob"), 3000);
+    assert.equal(audit.all().filter((e) => e.type === "TRANSFER").length, 1);
+  });
 });
```

### Solution Z (typecheck: PASS, tests: PASS)

```diff
diff --git a/src/ledger.ts b/src/ledger.ts
index 3d9a942..3506480 100644
--- a/src/ledger.ts
+++ b/src/ledger.ts
@@ -14,6 +14,7 @@ export class LedgerService {
   private readonly accounts: AccountStore;
   private readonly audit: AuditLogger;
   private readonly fees: FeeCalculator;
+  private readonly idempotencyCache = new Map<string, Receipt>();
   private receiptSeq = 0;
 
   constructor(accounts: AccountStore, audit: AuditLogger, fees = new FeeCalculator()) {
@@ -26,8 +27,12 @@ export class LedgerService {
     from: AccountId,
     to: AccountId,
     amountCents: number,
-    options: { isRetry?: boolean } = {}
+    options: { isRetry?: boolean; idempotencyKey?: string } = {}
   ): Receipt {
+    if (options.idempotencyKey) {
+      const cached = this.idempotencyCache.get(options.idempotencyKey);
+      if (cached) return cached;
+    }
     if (amountCents <= 0 || amountCents > MAX_TRANSFER_CENTS) {
       throw new InvalidAmountError(amountCents);
     }
@@ -70,6 +75,10 @@ export class LedgerService {
       timestamp: receipt.timestamp,
     });
 
+    if (options.idempotencyKey) {
+      this.idempotencyCache.set(options.idempotencyKey, receipt);
+    }
+
     return receipt;
   }
 
diff --git a/src/routes.ts b/src/routes.ts
index 9425539..94e2d70 100644
--- a/src/routes.ts
+++ b/src/routes.ts
@@ -32,7 +32,8 @@ export function createLedgerRouter(ledger: LedgerService): ApiRouter {
     const from = String(req.body?.from ?? "");
     const to = String(req.body?.to ?? "");
     const amountCents = Number(req.body?.amountCents ?? 0);
-    const receipt = ledger.transfer(from, to, amountCents);
+    const idempotencyKey = req.headers?.["idempotency-key"];
+    const receipt = ledger.transfer(from, to, amountCents, { idempotencyKey });
     return { status: 201, body: receipt };
   };
 
diff --git a/test/ledger.test.ts b/test/ledger.test.ts
index e2803cb..28d04e0 100644
--- a/test/ledger.test.ts
+++ b/test/ledger.test.ts
@@ -48,4 +48,25 @@ describe("LedgerService", () => {
     assert.equal(receipts.length, 1);
     assert.equal(pending.listUnsettled().length, 0);
   });
+
+  test("returns cached receipt for duplicate idempotencyKey without double-debiting or duplicating audit events", () => {
+    const first = ledger.transfer("alice", "bob", 1000, { idempotencyKey: "key-1" });
+    const second = ledger.transfer("alice", "bob", 1000, { idempotencyKey: "key-1" });
+
+    assert.deepEqual(second, first);
+    assert.equal(ledger.getBalance("alice"), 8970);
+    assert.equal(ledger.getBalance("bob"), 6000);
+    assert.equal(audit.all().filter((e) => e.type === "TRANSFER").length, 1);
+  });
+
+  test("does not cache failed transfers for idempotencyKey", () => {
+    assert.throws(
+      () => ledger.transfer("alice", "bob", 10000, { idempotencyKey: "key-fail" }),
+      InsufficientFundsError
+    );
+    const receipt = ledger.transfer("alice", "bob", 1000, { idempotencyKey: "key-fail" });
+    assert.equal(receipt.amountCents, 1000);
+    assert.equal(ledger.getBalance("alice"), 8970);
+    assert.equal(audit.all().filter((e) => e.type === "TRANSFER").length, 1);
+  });
 });
diff --git a/test/routes.test.ts b/test/routes.test.ts
index fff221a..3bfe4e4 100644
--- a/test/routes.test.ts
+++ b/test/routes.test.ts
@@ -21,4 +21,31 @@ describe("Ledger HTTP routes", () => {
     assert.equal(res.status, 201);
     assert.equal(ledger.getBalance("bob"), 3000);
   });
+
+  test("POST /transfers honors idempotency-key header on retries", () => {
+    const accounts = new InMemoryAccountStore([
+      { id: "alice", owner: "Alice", currency: "USD", balanceCents: 10000, frozen: false, createdAt: 1 },
+      { id: "bob", owner: "Bob", currency: "USD", balanceCents: 1000, frozen: false, createdAt: 1 },
+    ]);
+    const audit = new InMemoryAuditLogger();
+    const ledger = new LedgerService(accounts, audit);
+    const router = createLedgerRouter(ledger);
+
+    const req = {
+      method: "POST" as const,
+      path: "/transfers",
+      body: { from: "alice", to: "bob", amountCents: 2000 },
+      headers: { "idempotency-key": "req-abc-123" },
+    };
+
+    const res1 = router.dispatch(req);
+    const res2 = router.dispatch(req);
+
+    assert.equal(res1.status, 201);
+    assert.equal(res2.status, 201);
+    assert.deepEqual(res2.body, res1.body);
+    assert.equal(ledger.getBalance("alice"), 7965); // 10000 - (2000 + 25 + 10)
+    assert.equal(ledger.getBalance("bob"), 3000);
+    assert.equal(audit.all().filter((e) => e.type === "TRANSFER").length, 1);
+  });
 });
```

## Task: 1B-reason-refactor

### Solution X (typecheck: PASS, tests: PASS)

```diff
diff --git a/src/ledger.ts b/src/ledger.ts
index 3d9a942..4451b7e 100644
--- a/src/ledger.ts
+++ b/src/ledger.ts
@@ -26,6 +26,7 @@ export class LedgerService {
     from: AccountId,
     to: AccountId,
     amountCents: number,
+    reason: string,
     options: { isRetry?: boolean } = {}
   ): Receipt {
     if (amountCents <= 0 || amountCents > MAX_TRANSFER_CENTS) {
@@ -60,13 +61,14 @@ export class LedgerService {
       amountCents,
       feeCents,
       currency: src.currency,
+      reason,
       timestamp: Date.now(),
     };
 
     this.audit.record({
       type: "TRANSFER",
       actor: from,
-      details: { receiptId: receipt.id, to, amountCents, feeCents },
+      details: { receiptId: receipt.id, to, amountCents, feeCents, reason },
       timestamp: receipt.timestamp,
     });
 
diff --git a/src/reconcile.ts b/src/reconcile.ts
index f108326..b223fc0 100644
--- a/src/reconcile.ts
+++ b/src/reconcile.ts
@@ -16,7 +16,7 @@ export class ReconciliationJob {
   reconcilePending(): Receipt[] {
     const settled: Receipt[] = [];
     for (const item of this.pending.listUnsettled()) {
-      const receipt = this.ledger.transfer(item.from, item.to, item.amountCents, {
+      const receipt = this.ledger.transfer(item.from, item.to, item.amountCents, "reconciliation", {
         isRetry: item.attempts > 0,
       });
       this.pending.markSettled(item.id);
diff --git a/src/routes.ts b/src/routes.ts
index 9425539..d777fb6 100644
--- a/src/routes.ts
+++ b/src/routes.ts
@@ -32,7 +32,8 @@ export function createLedgerRouter(ledger: LedgerService): ApiRouter {
     const from = String(req.body?.from ?? "");
     const to = String(req.body?.to ?? "");
     const amountCents = Number(req.body?.amountCents ?? 0);
-    const receipt = ledger.transfer(from, to, amountCents);
+    const reason = String(req.body?.reason ?? "transfer");
+    const receipt = ledger.transfer(from, to, amountCents, reason);
     return { status: 201, body: receipt };
   };
 
diff --git a/src/types.ts b/src/types.ts
index dba4ce0..b50f18c 100644
--- a/src/types.ts
+++ b/src/types.ts
@@ -17,6 +17,7 @@ export interface Receipt {
   amountCents: number;
   feeCents: number;
   currency: Currency;
+  reason: string;
   timestamp: number;
 }
 
diff --git a/test/ledger.test.ts b/test/ledger.test.ts
index e2803cb..20260fc 100644
--- a/test/ledger.test.ts
+++ b/test/ledger.test.ts
@@ -24,20 +24,25 @@ describe("LedgerService", () => {
   });
 
   test("transfers funds and deducts fee", () => {
-    const receipt = ledger.transfer("alice", "bob", 1000);
+    const receipt = ledger.transfer("alice", "bob", 1000, "payment");
     assert.equal(receipt.amountCents, 1000);
     assert.equal(receipt.feeCents, 30); // 25 flat + 5 (0.5%)
+    assert.equal(receipt.reason, "payment");
     assert.equal(ledger.getBalance("alice"), 8970);
     assert.equal(ledger.getBalance("bob"), 6000);
+    const events = audit.all();
+    assert.equal(events.length, 1);
+    assert.equal(events[0].type, "TRANSFER");
+    assert.equal(events[0].details.reason, "payment");
   });
 
   test("rejects zero or negative amounts", () => {
-    assert.throws(() => ledger.transfer("alice", "bob", 0), InvalidAmountError);
-    assert.throws(() => ledger.transfer("alice", "bob", -100), InvalidAmountError);
+    assert.throws(() => ledger.transfer("alice", "bob", 0, "test"), InvalidAmountError);
+    assert.throws(() => ledger.transfer("alice", "bob", -100, "test"), InvalidAmountError);
   });
 
   test("rejects insufficient funds", () => {
-    assert.throws(() => ledger.transfer("alice", "bob", 10000), InsufficientFundsError);
+    assert.throws(() => ledger.transfer("alice", "bob", 10000, "test"), InsufficientFundsError);
   });
 
   test("reconciles pending transfers", () => {
```

### Solution Y (typecheck: PASS, tests: PASS)

```diff
diff --git a/src/ledger.ts b/src/ledger.ts
index 3d9a942..4451b7e 100644
--- a/src/ledger.ts
+++ b/src/ledger.ts
@@ -26,6 +26,7 @@ export class LedgerService {
     from: AccountId,
     to: AccountId,
     amountCents: number,
+    reason: string,
     options: { isRetry?: boolean } = {}
   ): Receipt {
     if (amountCents <= 0 || amountCents > MAX_TRANSFER_CENTS) {
@@ -60,13 +61,14 @@ export class LedgerService {
       amountCents,
       feeCents,
       currency: src.currency,
+      reason,
       timestamp: Date.now(),
     };
 
     this.audit.record({
       type: "TRANSFER",
       actor: from,
-      details: { receiptId: receipt.id, to, amountCents, feeCents },
+      details: { receiptId: receipt.id, to, amountCents, feeCents, reason },
       timestamp: receipt.timestamp,
     });
 
diff --git a/src/reconcile.ts b/src/reconcile.ts
index f108326..f35c88f 100644
--- a/src/reconcile.ts
+++ b/src/reconcile.ts
@@ -16,7 +16,7 @@ export class ReconciliationJob {
   reconcilePending(): Receipt[] {
     const settled: Receipt[] = [];
     for (const item of this.pending.listUnsettled()) {
-      const receipt = this.ledger.transfer(item.from, item.to, item.amountCents, {
+      const receipt = this.ledger.transfer(item.from, item.to, item.amountCents, "reconcile", {
         isRetry: item.attempts > 0,
       });
       this.pending.markSettled(item.id);
diff --git a/src/routes.ts b/src/routes.ts
index 9425539..d777fb6 100644
--- a/src/routes.ts
+++ b/src/routes.ts
@@ -32,7 +32,8 @@ export function createLedgerRouter(ledger: LedgerService): ApiRouter {
     const from = String(req.body?.from ?? "");
     const to = String(req.body?.to ?? "");
     const amountCents = Number(req.body?.amountCents ?? 0);
-    const receipt = ledger.transfer(from, to, amountCents);
+    const reason = String(req.body?.reason ?? "transfer");
+    const receipt = ledger.transfer(from, to, amountCents, reason);
     return { status: 201, body: receipt };
   };
 
diff --git a/src/types.ts b/src/types.ts
index dba4ce0..b50f18c 100644
--- a/src/types.ts
+++ b/src/types.ts
@@ -17,6 +17,7 @@ export interface Receipt {
   amountCents: number;
   feeCents: number;
   currency: Currency;
+  reason: string;
   timestamp: number;
 }
 
diff --git a/test/ledger.test.ts b/test/ledger.test.ts
index e2803cb..36606c2 100644
--- a/test/ledger.test.ts
+++ b/test/ledger.test.ts
@@ -24,20 +24,21 @@ describe("LedgerService", () => {
   });
 
   test("transfers funds and deducts fee", () => {
-    const receipt = ledger.transfer("alice", "bob", 1000);
+    const receipt = ledger.transfer("alice", "bob", 1000, "test transfer");
     assert.equal(receipt.amountCents, 1000);
     assert.equal(receipt.feeCents, 30); // 25 flat + 5 (0.5%)
+    assert.equal(receipt.reason, "test transfer");
     assert.equal(ledger.getBalance("alice"), 8970);
     assert.equal(ledger.getBalance("bob"), 6000);
   });
 
   test("rejects zero or negative amounts", () => {
-    assert.throws(() => ledger.transfer("alice", "bob", 0), InvalidAmountError);
-    assert.throws(() => ledger.transfer("alice", "bob", -100), InvalidAmountError);
+    assert.throws(() => ledger.transfer("alice", "bob", 0, "invalid"), InvalidAmountError);
+    assert.throws(() => ledger.transfer("alice", "bob", -100, "invalid"), InvalidAmountError);
   });
 
   test("rejects insufficient funds", () => {
-    assert.throws(() => ledger.transfer("alice", "bob", 10000), InsufficientFundsError);
+    assert.throws(() => ledger.transfer("alice", "bob", 10000, "too much"), InsufficientFundsError);
   });
 
   test("reconciles pending transfers", () => {
```

### Solution Z (typecheck: PASS, tests: PASS)

```diff
diff --git a/src/ledger.ts b/src/ledger.ts
index 3d9a942..a41836d 100644
--- a/src/ledger.ts
+++ b/src/ledger.ts
@@ -26,6 +26,7 @@ export class LedgerService {
     from: AccountId,
     to: AccountId,
     amountCents: number,
+    reason: string,
     options: { isRetry?: boolean } = {}
   ): Receipt {
     if (amountCents <= 0 || amountCents > MAX_TRANSFER_CENTS) {
@@ -59,6 +60,7 @@ export class LedgerService {
       to,
       amountCents,
       feeCents,
+      reason,
       currency: src.currency,
       timestamp: Date.now(),
     };
@@ -66,7 +68,7 @@ export class LedgerService {
     this.audit.record({
       type: "TRANSFER",
       actor: from,
-      details: { receiptId: receipt.id, to, amountCents, feeCents },
+      details: { receiptId: receipt.id, to, amountCents, feeCents, reason },
       timestamp: receipt.timestamp,
     });
 
diff --git a/src/reconcile.ts b/src/reconcile.ts
index f108326..f35c88f 100644
--- a/src/reconcile.ts
+++ b/src/reconcile.ts
@@ -16,7 +16,7 @@ export class ReconciliationJob {
   reconcilePending(): Receipt[] {
     const settled: Receipt[] = [];
     for (const item of this.pending.listUnsettled()) {
-      const receipt = this.ledger.transfer(item.from, item.to, item.amountCents, {
+      const receipt = this.ledger.transfer(item.from, item.to, item.amountCents, "reconcile", {
         isRetry: item.attempts > 0,
       });
       this.pending.markSettled(item.id);
diff --git a/src/routes.ts b/src/routes.ts
index 9425539..d777fb6 100644
--- a/src/routes.ts
+++ b/src/routes.ts
@@ -32,7 +32,8 @@ export function createLedgerRouter(ledger: LedgerService): ApiRouter {
     const from = String(req.body?.from ?? "");
     const to = String(req.body?.to ?? "");
     const amountCents = Number(req.body?.amountCents ?? 0);
-    const receipt = ledger.transfer(from, to, amountCents);
+    const reason = String(req.body?.reason ?? "transfer");
+    const receipt = ledger.transfer(from, to, amountCents, reason);
     return { status: 201, body: receipt };
   };
 
diff --git a/src/types.ts b/src/types.ts
index dba4ce0..8f4a013 100644
--- a/src/types.ts
+++ b/src/types.ts
@@ -16,6 +16,7 @@ export interface Receipt {
   to: AccountId;
   amountCents: number;
   feeCents: number;
+  reason: string;
   currency: Currency;
   timestamp: number;
 }
diff --git a/test/ledger.test.ts b/test/ledger.test.ts
index e2803cb..2e1b974 100644
--- a/test/ledger.test.ts
+++ b/test/ledger.test.ts
@@ -24,20 +24,21 @@ describe("LedgerService", () => {
   });
 
   test("transfers funds and deducts fee", () => {
-    const receipt = ledger.transfer("alice", "bob", 1000);
+    const receipt = ledger.transfer("alice", "bob", 1000, "payment");
     assert.equal(receipt.amountCents, 1000);
     assert.equal(receipt.feeCents, 30); // 25 flat + 5 (0.5%)
+    assert.equal(receipt.reason, "payment");
     assert.equal(ledger.getBalance("alice"), 8970);
     assert.equal(ledger.getBalance("bob"), 6000);
   });
 
   test("rejects zero or negative amounts", () => {
-    assert.throws(() => ledger.transfer("alice", "bob", 0), InvalidAmountError);
-    assert.throws(() => ledger.transfer("alice", "bob", -100), InvalidAmountError);
+    assert.throws(() => ledger.transfer("alice", "bob", 0, "payment"), InvalidAmountError);
+    assert.throws(() => ledger.transfer("alice", "bob", -100, "payment"), InvalidAmountError);
   });
 
   test("rejects insufficient funds", () => {
-    assert.throws(() => ledger.transfer("alice", "bob", 10000), InsufficientFundsError);
+    assert.throws(() => ledger.transfer("alice", "bob", 10000, "payment"), InsufficientFundsError);
   });
 
   test("reconciles pending transfers", () => {
```

## Task: 2A-task-timeout

### Solution X (typecheck: PASS, tests: PASS)

```diff
diff --git a/src/errors.ts b/src/errors.ts
index b6dcdae..a725d6e 100644
--- a/src/errors.ts
+++ b/src/errors.ts
@@ -11,3 +11,14 @@ export class UnknownDependencyError extends Error {
     super(`Task "${taskId}" depends on unknown task "${depId}"`);
   }
 }
+
+export class TaskTimeoutError extends Error {
+  readonly taskId: string;
+  readonly timeoutMs: number;
+  constructor(taskId: string, timeoutMs: number) {
+    super(`Task "${taskId}" timed out after ${timeoutMs}ms`);
+    this.name = "TaskTimeoutError";
+    this.taskId = taskId;
+    this.timeoutMs = timeoutMs;
+  }
+}
diff --git a/src/scheduler.ts b/src/scheduler.ts
index 89faf70..a3bcf90 100644
--- a/src/scheduler.ts
+++ b/src/scheduler.ts
@@ -1,4 +1,4 @@
-import { CyclicDependencyError, UnknownDependencyError } from "./errors.ts";
+import { CyclicDependencyError, TaskTimeoutError, UnknownDependencyError } from "./errors.ts";
 import { MemoryStateStore, type StateStore } from "./state-store.ts";
 import type { RunSummary, TaskDefinition } from "./types.ts";
 
@@ -70,7 +70,19 @@ export class DagScheduler {
 
       this.store.saveState(id, { taskId: id, status: "running" });
       try {
-        const output = await task.run({ taskId: id, results });
+        let timer: ReturnType<typeof setTimeout> | undefined;
+        const output = await (task.timeoutMs !== undefined
+          ? Promise.race([
+              Promise.resolve().then(() => task.run({ taskId: id, results })),
+              new Promise<never>((_, reject) => {
+                timer = setTimeout(() => {
+                  reject(new TaskTimeoutError(id, task.timeoutMs!));
+                }, task.timeoutMs);
+              }),
+            ]).finally(() => {
+              if (timer !== undefined) clearTimeout(timer);
+            })
+          : task.run({ taskId: id, results }));
         results.set(id, output);
         this.store.saveState(id, { taskId: id, status: "succeeded", output });
       } catch (err) {
diff --git a/src/types.ts b/src/types.ts
index 471fbaa..1d6a322 100644
--- a/src/types.ts
+++ b/src/types.ts
@@ -4,6 +4,7 @@ export interface TaskDefinition {
   id: string;
   deps: string[];
   softDeps?: string[];
+  timeoutMs?: number;
   run: (ctx: TaskContext) => Promise<unknown> | unknown;
 }
 
diff --git a/test/scheduler.test.ts b/test/scheduler.test.ts
index 068fb89..68f9290 100644
--- a/test/scheduler.test.ts
+++ b/test/scheduler.test.ts
@@ -1,6 +1,6 @@
 import assert from "node:assert/strict";
 import { describe, test } from "node:test";
-import { CyclicDependencyError } from "../src/errors.ts";
+import { CyclicDependencyError, TaskTimeoutError } from "../src/errors.ts";
 import { runPipeline, seedCompletedState } from "../src/runner-cli.ts";
 import { DagScheduler } from "../src/scheduler.ts";
 import { MemoryStateStore } from "../src/state-store.ts";
@@ -36,4 +36,20 @@ describe("DagScheduler", () => {
     seedCompletedState(store, "init", { ok: true });
     assert.equal(store.getState("init")?.status, "succeeded");
   });
+
+  test("times out slow task and skips downstream dependent", async () => {
+    const expectedErr = new TaskTimeoutError("slow", 10);
+    const { summary } = await runPipeline([
+      {
+        id: "slow",
+        deps: [],
+        timeoutMs: 10,
+        run: () => new Promise((resolve) => setTimeout(resolve, 60)),
+      },
+      { id: "after", deps: ["slow"], run: () => 1 },
+    ]);
+    assert.equal(summary.states["slow"].status, "failed");
+    assert.equal(summary.states["slow"].error, expectedErr.message);
+    assert.equal(summary.states["after"].status, "skipped");
+  });
 });
```

### Solution Y (typecheck: PASS, tests: PASS)

```diff
diff --git a/src/errors.ts b/src/errors.ts
index b6dcdae..3887ddd 100644
--- a/src/errors.ts
+++ b/src/errors.ts
@@ -11,3 +11,13 @@ export class UnknownDependencyError extends Error {
     super(`Task "${taskId}" depends on unknown task "${depId}"`);
   }
 }
+
+export class TaskTimeoutError extends Error {
+  readonly taskId: string;
+  readonly timeoutMs: number;
+  constructor(taskId: string, timeoutMs: number) {
+    super(`Task "${taskId}" timed out after ${timeoutMs}ms`);
+    this.taskId = taskId;
+    this.timeoutMs = timeoutMs;
+  }
+}
diff --git a/src/scheduler.ts b/src/scheduler.ts
index 89faf70..9f48f1c 100644
--- a/src/scheduler.ts
+++ b/src/scheduler.ts
@@ -1,4 +1,4 @@
-import { CyclicDependencyError, UnknownDependencyError } from "./errors.ts";
+import { CyclicDependencyError, TaskTimeoutError, UnknownDependencyError } from "./errors.ts";
 import { MemoryStateStore, type StateStore } from "./state-store.ts";
 import type { RunSummary, TaskDefinition } from "./types.ts";
 
@@ -70,7 +70,24 @@ export class DagScheduler {
 
       this.store.saveState(id, { taskId: id, status: "running" });
       try {
-        const output = await task.run({ taskId: id, results });
+        const runPromise = Promise.resolve(task.run({ taskId: id, results }));
+        let output: unknown;
+        if (task.timeoutMs !== undefined) {
+          runPromise.catch(() => {});
+          let timer: ReturnType<typeof setTimeout> | undefined;
+          const timeoutPromise = new Promise<never>((_, reject) => {
+            timer = setTimeout(() => {
+              reject(new TaskTimeoutError(id, task.timeoutMs!));
+            }, task.timeoutMs);
+          });
+          try {
+            output = await Promise.race([runPromise, timeoutPromise]);
+          } finally {
+            if (timer !== undefined) clearTimeout(timer);
+          }
+        } else {
+          output = await runPromise;
+        }
         results.set(id, output);
         this.store.saveState(id, { taskId: id, status: "succeeded", output });
       } catch (err) {
diff --git a/src/types.ts b/src/types.ts
index 471fbaa..1d6a322 100644
--- a/src/types.ts
+++ b/src/types.ts
@@ -4,6 +4,7 @@ export interface TaskDefinition {
   id: string;
   deps: string[];
   softDeps?: string[];
+  timeoutMs?: number;
   run: (ctx: TaskContext) => Promise<unknown> | unknown;
 }
 
diff --git a/test/scheduler.test.ts b/test/scheduler.test.ts
index 068fb89..dea2426 100644
--- a/test/scheduler.test.ts
+++ b/test/scheduler.test.ts
@@ -31,6 +31,21 @@ describe("DagScheduler", () => {
     assert.throws(() => sched.topologicalOrder(), CyclicDependencyError);
   });
 
+  test("times out slow tasks and skips downstream dependents", async () => {
+    const { summary } = await runPipeline([
+      {
+        id: "a",
+        deps: [],
+        timeoutMs: 20,
+        run: () => new Promise((resolve) => setTimeout(resolve, 200).unref()),
+      },
+      { id: "b", deps: ["a"], run: () => 1 },
+    ]);
+    assert.equal(summary.states["a"].status, "failed");
+    assert.match(summary.states["a"].error ?? "", /timed out/);
+    assert.equal(summary.states["b"].status, "skipped");
+  });
+
   test("seeds completed state into store", () => {
     const store = new MemoryStateStore();
     seedCompletedState(store, "init", { ok: true });
```

### Solution Z (typecheck: PASS, tests: PASS)

```diff
diff --git a/src/errors.ts b/src/errors.ts
index b6dcdae..2a2e89a 100644
--- a/src/errors.ts
+++ b/src/errors.ts
@@ -11,3 +11,15 @@ export class UnknownDependencyError extends Error {
     super(`Task "${taskId}" depends on unknown task "${depId}"`);
   }
 }
+
+
+export class TaskTimeoutError extends Error {
+  readonly taskId: string;
+  readonly timeoutMs: number;
+  constructor(taskId: string, timeoutMs: number) {
+    super(`Task "${taskId}" timed out after ${timeoutMs}ms`);
+    this.name = "TaskTimeoutError";
+    this.taskId = taskId;
+    this.timeoutMs = timeoutMs;
+  }
+}
diff --git a/src/scheduler.ts b/src/scheduler.ts
index 89faf70..45aa03a 100644
--- a/src/scheduler.ts
+++ b/src/scheduler.ts
@@ -1,6 +1,8 @@
 import { CyclicDependencyError, UnknownDependencyError } from "./errors.ts";
 import { MemoryStateStore, type StateStore } from "./state-store.ts";
 import type { RunSummary, TaskDefinition } from "./types.ts";
+import { TaskTimeoutError } from "./errors.ts";
+
 
 export class DagScheduler {
   private readonly tasks = new Map<string, TaskDefinition>();
@@ -70,7 +72,25 @@ export class DagScheduler {
 
       this.store.saveState(id, { taskId: id, status: "running" });
       try {
-        const output = await task.run({ taskId: id, results });
+        let output: unknown;
+        if (task.timeoutMs !== undefined) {
+          const timeoutMs = task.timeoutMs;
+          let timer: ReturnType<typeof setTimeout> | undefined;
+          try {
+            output = await Promise.race([
+              Promise.resolve().then(() => task.run({ taskId: id, results })),
+              new Promise<never>((_, reject) => {
+                timer = setTimeout(() => {
+                  reject(new TaskTimeoutError(id, timeoutMs));
+                }, timeoutMs);
+              }),
+            ]);
+          } finally {
+            if (timer !== undefined) clearTimeout(timer);
+          }
+        } else {
+          output = await task.run({ taskId: id, results });
+        }
         results.set(id, output);
         this.store.saveState(id, { taskId: id, status: "succeeded", output });
       } catch (err) {
diff --git a/src/types.ts b/src/types.ts
index 471fbaa..1d6a322 100644
--- a/src/types.ts
+++ b/src/types.ts
@@ -4,6 +4,7 @@ export interface TaskDefinition {
   id: string;
   deps: string[];
   softDeps?: string[];
+  timeoutMs?: number;
   run: (ctx: TaskContext) => Promise<unknown> | unknown;
 }
 
diff --git a/test/scheduler.test.ts b/test/scheduler.test.ts
index 068fb89..2d5c9a2 100644
--- a/test/scheduler.test.ts
+++ b/test/scheduler.test.ts
@@ -24,6 +24,26 @@ describe("DagScheduler", () => {
     assert.equal(summary.states["b"].status, "skipped");
   });
 
+  
+  test("times out slow tasks and skips downstream dependents", async () => {
+    let slowTimer: ReturnType<typeof setTimeout> | undefined;
+    const { summary } = await runPipeline([
+      {
+        id: "slow",
+        deps: [],
+        timeoutMs: 20,
+        run: () => new Promise((resolve) => {
+          slowTimer = setTimeout(() => resolve("done"), 5000);
+        }),
+      },
+      { id: "downstream", deps: ["slow"], run: () => 1 },
+    ]);
+    if (slowTimer !== undefined) clearTimeout(slowTimer);
+    assert.equal(summary.states["slow"].status, "failed");
+    assert.match(summary.states["slow"].error ?? "", /timed out/i);
+    assert.equal(summary.states["downstream"].status, "skipped");
+  });
+
   test("detects hard dependency cycles", () => {
     const sched = new DagScheduler();
     sched.register({ id: "a", deps: ["b"], run: () => 1 });
```

## Task: 2B-rename-persist

### Solution X (typecheck: PASS, tests: PASS)

```diff
diff --git a/src/runner-cli.ts b/src/runner-cli.ts
index e94c6fd..8751db1 100644
--- a/src/runner-cli.ts
+++ b/src/runner-cli.ts
@@ -14,7 +14,7 @@ export async function runPipeline(tasks: TaskDefinition[]): Promise<{
 }
 
 export function seedCompletedState(store: MemoryStateStore, taskId: string, output: unknown): void {
-  store.saveState(taskId, { taskId, status: "succeeded", output });
+  store.persistState(taskId, { taskId, status: "succeeded", output }, 1);
 }
 
 export function cliMiscHelper1(input: string, factor = 1): string {
diff --git a/src/scheduler.ts b/src/scheduler.ts
index 89faf70..68f7b11 100644
--- a/src/scheduler.ts
+++ b/src/scheduler.ts
@@ -56,6 +56,7 @@ export class DagScheduler {
   async run(): Promise<RunSummary> {
     const order = this.topologicalOrder();
     const results = new Map<string, unknown>();
+    let version = 0;
 
     for (const id of order) {
       const task = this.tasks.get(id)!;
@@ -64,18 +65,18 @@ export class DagScheduler {
         return st === "failed" || st === "skipped";
       });
       if (depFailed) {
-        this.store.saveState(id, { taskId: id, status: "skipped" });
+        this.store.persistState(id, { taskId: id, status: "skipped" }, ++version);
         continue;
       }
 
-      this.store.saveState(id, { taskId: id, status: "running" });
+      this.store.persistState(id, { taskId: id, status: "running" }, ++version);
       try {
         const output = await task.run({ taskId: id, results });
         results.set(id, output);
-        this.store.saveState(id, { taskId: id, status: "succeeded", output });
+        this.store.persistState(id, { taskId: id, status: "succeeded", output }, ++version);
       } catch (err) {
         const message = err instanceof Error ? err.message : String(err);
-        this.store.saveState(id, { taskId: id, status: "failed", error: message });
+        this.store.persistState(id, { taskId: id, status: "failed", error: message }, ++version);
       }
     }
 
diff --git a/src/state-store.ts b/src/state-store.ts
index e4cf65b..c57793b 100644
--- a/src/state-store.ts
+++ b/src/state-store.ts
@@ -1,7 +1,7 @@
 import type { TaskState } from "./types.ts";
 
 export interface StateStore {
-  saveState(taskId: string, state: TaskState): void;
+  persistState(taskId: string, state: TaskState, version: number): void;
   getState(taskId: string): TaskState | undefined;
   allStates(): Record<string, TaskState>;
 }
@@ -9,7 +9,7 @@ export interface StateStore {
 export class MemoryStateStore implements StateStore {
   private readonly map = new Map<string, TaskState>();
 
-  saveState(taskId: string, state: TaskState): void {
+  persistState(taskId: string, state: TaskState, _version: number): void {
     this.map.set(taskId, { ...state });
   }
 
@@ -32,9 +32,9 @@ export class LoggingStateStore implements StateStore {
     this.inner = inner;
   }
 
-  saveState(taskId: string, state: TaskState): void {
-    this.log.push(`${taskId}:${state.status}`);
-    this.inner.saveState(taskId, state);
+  persistState(taskId: string, state: TaskState, version: number): void {
+    this.log.push(`${taskId}:${state.status}@v${version}`);
+    this.inner.persistState(taskId, state, version);
   }
 
   getState(taskId: string): TaskState | undefined {
```

### Solution Y (typecheck: PASS, tests: PASS)

```diff
diff --git a/src/runner-cli.ts b/src/runner-cli.ts
index e94c6fd..8751db1 100644
--- a/src/runner-cli.ts
+++ b/src/runner-cli.ts
@@ -14,7 +14,7 @@ export async function runPipeline(tasks: TaskDefinition[]): Promise<{
 }
 
 export function seedCompletedState(store: MemoryStateStore, taskId: string, output: unknown): void {
-  store.saveState(taskId, { taskId, status: "succeeded", output });
+  store.persistState(taskId, { taskId, status: "succeeded", output }, 1);
 }
 
 export function cliMiscHelper1(input: string, factor = 1): string {
diff --git a/src/scheduler.ts b/src/scheduler.ts
index 89faf70..68f7b11 100644
--- a/src/scheduler.ts
+++ b/src/scheduler.ts
@@ -56,6 +56,7 @@ export class DagScheduler {
   async run(): Promise<RunSummary> {
     const order = this.topologicalOrder();
     const results = new Map<string, unknown>();
+    let version = 0;
 
     for (const id of order) {
       const task = this.tasks.get(id)!;
@@ -64,18 +65,18 @@ export class DagScheduler {
         return st === "failed" || st === "skipped";
       });
       if (depFailed) {
-        this.store.saveState(id, { taskId: id, status: "skipped" });
+        this.store.persistState(id, { taskId: id, status: "skipped" }, ++version);
         continue;
       }
 
-      this.store.saveState(id, { taskId: id, status: "running" });
+      this.store.persistState(id, { taskId: id, status: "running" }, ++version);
       try {
         const output = await task.run({ taskId: id, results });
         results.set(id, output);
-        this.store.saveState(id, { taskId: id, status: "succeeded", output });
+        this.store.persistState(id, { taskId: id, status: "succeeded", output }, ++version);
       } catch (err) {
         const message = err instanceof Error ? err.message : String(err);
-        this.store.saveState(id, { taskId: id, status: "failed", error: message });
+        this.store.persistState(id, { taskId: id, status: "failed", error: message }, ++version);
       }
     }
 
diff --git a/src/state-store.ts b/src/state-store.ts
index e4cf65b..c57793b 100644
--- a/src/state-store.ts
+++ b/src/state-store.ts
@@ -1,7 +1,7 @@
 import type { TaskState } from "./types.ts";
 
 export interface StateStore {
-  saveState(taskId: string, state: TaskState): void;
+  persistState(taskId: string, state: TaskState, version: number): void;
   getState(taskId: string): TaskState | undefined;
   allStates(): Record<string, TaskState>;
 }
@@ -9,7 +9,7 @@ export interface StateStore {
 export class MemoryStateStore implements StateStore {
   private readonly map = new Map<string, TaskState>();
 
-  saveState(taskId: string, state: TaskState): void {
+  persistState(taskId: string, state: TaskState, _version: number): void {
     this.map.set(taskId, { ...state });
   }
 
@@ -32,9 +32,9 @@ export class LoggingStateStore implements StateStore {
     this.inner = inner;
   }
 
-  saveState(taskId: string, state: TaskState): void {
-    this.log.push(`${taskId}:${state.status}`);
-    this.inner.saveState(taskId, state);
+  persistState(taskId: string, state: TaskState, version: number): void {
+    this.log.push(`${taskId}:${state.status}@v${version}`);
+    this.inner.persistState(taskId, state, version);
   }
 
   getState(taskId: string): TaskState | undefined {
diff --git a/test/scheduler.test.ts b/test/scheduler.test.ts
index 068fb89..ee8cc8e 100644
--- a/test/scheduler.test.ts
+++ b/test/scheduler.test.ts
@@ -3,7 +3,7 @@ import { describe, test } from "node:test";
 import { CyclicDependencyError } from "../src/errors.ts";
 import { runPipeline, seedCompletedState } from "../src/runner-cli.ts";
 import { DagScheduler } from "../src/scheduler.ts";
-import { MemoryStateStore } from "../src/state-store.ts";
+import { LoggingStateStore, MemoryStateStore } from "../src/state-store.ts";
 
 describe("DagScheduler", () => {
   test("executes tasks in dependency order", async () => {
@@ -36,4 +36,15 @@ describe("DagScheduler", () => {
     seedCompletedState(store, "init", { ok: true });
     assert.equal(store.getState("init")?.status, "succeeded");
   });
+
+  test("logs versioned state transitions in LoggingStateStore", async () => {
+    const { auditLog } = await runPipeline([
+      { id: "a", deps: [], run: () => 1 },
+    ]);
+    assert.deepEqual(auditLog, ["a:running@v1", "a:succeeded@v2"]);
+
+    const logged = new LoggingStateStore(new MemoryStateStore());
+    logged.persistState("t1", { taskId: "t1", status: "succeeded", output: 99 }, 3);
+    assert.deepEqual(logged.log, ["t1:succeeded@v3"]);
+  });
 });
```

### Solution Z (typecheck: PASS, tests: PASS)

```diff
diff --git a/src/runner-cli.ts b/src/runner-cli.ts
index e94c6fd..8751db1 100644
--- a/src/runner-cli.ts
+++ b/src/runner-cli.ts
@@ -14,7 +14,7 @@ export async function runPipeline(tasks: TaskDefinition[]): Promise<{
 }
 
 export function seedCompletedState(store: MemoryStateStore, taskId: string, output: unknown): void {
-  store.saveState(taskId, { taskId, status: "succeeded", output });
+  store.persistState(taskId, { taskId, status: "succeeded", output }, 1);
 }
 
 export function cliMiscHelper1(input: string, factor = 1): string {
diff --git a/src/scheduler.ts b/src/scheduler.ts
index 89faf70..68f7b11 100644
--- a/src/scheduler.ts
+++ b/src/scheduler.ts
@@ -56,6 +56,7 @@ export class DagScheduler {
   async run(): Promise<RunSummary> {
     const order = this.topologicalOrder();
     const results = new Map<string, unknown>();
+    let version = 0;
 
     for (const id of order) {
       const task = this.tasks.get(id)!;
@@ -64,18 +65,18 @@ export class DagScheduler {
         return st === "failed" || st === "skipped";
       });
       if (depFailed) {
-        this.store.saveState(id, { taskId: id, status: "skipped" });
+        this.store.persistState(id, { taskId: id, status: "skipped" }, ++version);
         continue;
       }
 
-      this.store.saveState(id, { taskId: id, status: "running" });
+      this.store.persistState(id, { taskId: id, status: "running" }, ++version);
       try {
         const output = await task.run({ taskId: id, results });
         results.set(id, output);
-        this.store.saveState(id, { taskId: id, status: "succeeded", output });
+        this.store.persistState(id, { taskId: id, status: "succeeded", output }, ++version);
       } catch (err) {
         const message = err instanceof Error ? err.message : String(err);
-        this.store.saveState(id, { taskId: id, status: "failed", error: message });
+        this.store.persistState(id, { taskId: id, status: "failed", error: message }, ++version);
       }
     }
 
diff --git a/src/state-store.ts b/src/state-store.ts
index e4cf65b..c57793b 100644
--- a/src/state-store.ts
+++ b/src/state-store.ts
@@ -1,7 +1,7 @@
 import type { TaskState } from "./types.ts";
 
 export interface StateStore {
-  saveState(taskId: string, state: TaskState): void;
+  persistState(taskId: string, state: TaskState, version: number): void;
   getState(taskId: string): TaskState | undefined;
   allStates(): Record<string, TaskState>;
 }
@@ -9,7 +9,7 @@ export interface StateStore {
 export class MemoryStateStore implements StateStore {
   private readonly map = new Map<string, TaskState>();
 
-  saveState(taskId: string, state: TaskState): void {
+  persistState(taskId: string, state: TaskState, _version: number): void {
     this.map.set(taskId, { ...state });
   }
 
@@ -32,9 +32,9 @@ export class LoggingStateStore implements StateStore {
     this.inner = inner;
   }
 
-  saveState(taskId: string, state: TaskState): void {
-    this.log.push(`${taskId}:${state.status}`);
-    this.inner.saveState(taskId, state);
+  persistState(taskId: string, state: TaskState, version: number): void {
+    this.log.push(`${taskId}:${state.status}@v${version}`);
+    this.inner.persistState(taskId, state, version);
   }
 
   getState(taskId: string): TaskState | undefined {
```
