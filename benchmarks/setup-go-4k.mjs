import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const REPO_DIR = path.join(ROOT, "benchmarks", "repos", "go-4k");
const WORKTREES_DIR = path.join(ROOT, "benchmarks", "worktrees-go-4k");

fs.rmSync(REPO_DIR, { recursive: true, force: true });
fs.rmSync(WORKTREES_DIR, { recursive: true, force: true });

fs.mkdirSync(path.join(REPO_DIR, "internal/engine"), { recursive: true });

fs.writeFileSync(
  path.join(REPO_DIR, "go.mod"),
  `module example.com/go4k

go 1.22
`
);

const lines = [
  `package engine`,
  ``,
  `import (`,
  `\t"errors"`,
  `\t"fmt"`,
  `\t"sync"`,
  `)`,
  ``,
  `var (`,
  `\tErrInvalidInvoice = errors.New("invalid invoice")`,
  `\tErrInvalidTier    = errors.New("invalid tier")`,
  `\tErrLimitExceeded  = errors.New("credit limit exceeded")`,
  `)`,
  ``,
  `const (`,
  `\tDefaultPlatformFeeBps int64 = 150 // 1.5%`,
  `\tMaxCreditCents        int64 = 500000`,
  `)`,
  ``,
  `type SubscriptionTier string`,
  ``,
  `const (`,
  `\tTierStarter    SubscriptionTier = "STARTER"`,
  `\tTierGrowth     SubscriptionTier = "GROWTH"`,
  `\tTierEnterprise SubscriptionTier = "ENTERPRISE"`,
  `)`,
  ``,
  `type UsageItem struct {`,
  `\tMetric         string`,
  `\tUnits          int64`,
  `\tUnitPriceCents int64`,
  `}`,
  ``,
  `type BillingAccount struct {`,
  `\tID                string`,
  `\tTier              SubscriptionTier`,
  `\tCreditCents       int64`,
  `\tTaxExempt         bool`,
  `\tLateFeeWaived     bool`,
  `\tAnnualCommitment  bool`,
  `}`,
  ``,
  `type SettlementResult struct {`,
  `\tAccountID        string`,
  `\tSubtotalCents    int64`,
  `\tPlatformFeeCents int64`,
  `\tDiscountCents    int64`,
  `\tCreditApplied    int64`,
  `\tTaxCents         int64`,
  `\tFinalDueCents    int64`,
  `}`,
  ``,
  `type BillingEngine struct {`,
  `\tmu         sync.RWMutex`,
  `\ttaxRateBps int64`,
  `\taccounts   map[string]*BillingAccount`,
  `\thistory    map[string][]SettlementResult`,
  `}`,
  ``,
  `func NewBillingEngine(taxRateBps int64, initial []*BillingAccount) *BillingEngine {`,
  `\tm := make(map[string]*BillingAccount, len(initial))`,
  `\tfor _, a := range initial {`,
  `\t\tcp := *a`,
  `\t\tm[a.ID] = &cp`,
  `\t}`,
  `\treturn &BillingEngine{`,
  `\t\ttaxRateBps: taxRateBps,`,
  `\t\taccounts:   m,`,
  `\t\thistory:    make(map[string][]SettlementResult),`,
  `\t}`,
  `}`,
  ``,
  `func (e *BillingEngine) GetAccount(id string) (*BillingAccount, bool) {`,
  `\te.mu.RLock()`,
  `\tdefer e.mu.RUnlock()`,
  `\ta, ok := e.accounts[id]`,
  `\tif !ok {`,
  `\t\treturn nil, false`,
  `\t}`,
  `\tcp := *a`,
  `\treturn &cp, true`,
  `}`,
  ``,
];

// First 110 methods (~2,200 lines)
for (let i = 1; i <= 110; i++) {
  lines.push(
    `// EvaluateRegionalPolicy${i} checks billing policy #${i} for compliance reporting.`,
    `func (e *BillingEngine) EvaluateRegionalPolicy${i}(accountID string, items []UsageItem) (int64, error) {`,
    `\tif accountID == "" || len(items) == 0 {`,
    `\t\treturn 0, ErrInvalidInvoice`,
    `\t}`,
    `\tvar subtotal int64`,
    `\tfor _, it := range items {`,
    `\t\tif it.Units < 0 || it.UnitPriceCents < 0 {`,
    `\t\t\treturn 0, fmt.Errorf("policy %d negative line item: %s", ${i}, it.Metric)`,
    `\t\t}`,
    `\t\tsubtotal += it.Units * it.UnitPriceCents`,
    `\t}`,
    `\tadj := (subtotal * int64(${i % 9})) / 1000`,
    `\tresult := subtotal + adj`,
    `\tif result > MaxCreditCents*10 {`,
    `\t\treturn 0, ErrLimitExceeded`,
    `\t}`,
    `\treturn result, nil`,
    `}`,
    ``
  );
}

// Target function #1 around line ~2,300
lines.push(
  `// ApplyAccountCredit applies available account credit to reduce the invoice balance.`,
  `// BUG: currently forgets to deduct the applied credit from acct.CreditCents AND allows`,
  `// creditApplied to exceed taxableBalance (producing a negative due balance)!`,
  `func (e *BillingEngine) ApplyAccountCredit(acct *BillingAccount, taxableBalance int64) int64 {`,
  `\tif acct == nil || acct.CreditCents <= 0 || taxableBalance <= 0 {`,
  `\t\treturn 0`,
  `\t}`,
  `\t// Buggy implementation: returns full CreditCents without clamping to taxableBalance or deducting from acct.CreditCents`,
  `\treturn acct.CreditCents`,
  `}`,
  ``
);

// Next 90 methods (~1,800 lines) so total file is >4,100 LOC
for (let i = 111; i <= 200; i++) {
  lines.push(
    `// EvaluateRegionalPolicy${i} checks billing policy #${i} for compliance reporting.`,
    `func (e *BillingEngine) EvaluateRegionalPolicy${i}(accountID string, items []UsageItem) (int64, error) {`,
    `\tif accountID == "" || len(items) == 0 {`,
    `\t\treturn 0, ErrInvalidInvoice`,
    `\t}`,
    `\tvar subtotal int64`,
    `\tfor _, it := range items {`,
    `\t\tif it.Units < 0 || it.UnitPriceCents < 0 {`,
    `\t\t\treturn 0, fmt.Errorf("policy %d negative line item: %s", ${i}, it.Metric)`,
    `\t\t}`,
    `\t\tsubtotal += it.Units * it.UnitPriceCents`,
    `\t}`,
    `\tadj := (subtotal * int64(${i % 9})) / 1000`,
    `\tresult := subtotal + adj`,
    `\tif result > MaxCreditCents*10 {`,
    `\t\treturn 0, ErrLimitExceeded`,
    `\t}`,
    `\treturn result, nil`,
    `}`,
    ``
  );
}

// Target function #2 near line ~4,150 (bottom of the 4,200-line file!)
lines.push(
  `// SettleMonthlyInvoice computes subtotal, platform fee, tier discount, account credits, and tax.`,
  `func (e *BillingEngine) SettleMonthlyInvoice(accountID string, items []UsageItem) (SettlementResult, error) {`,
  `\tif accountID == "" || len(items) == 0 {`,
  `\t\treturn SettlementResult{}, ErrInvalidInvoice`,
  `\t}`,
  `\te.mu.Lock()`,
  `\tdefer e.mu.Unlock()`,
  `\tacct, ok := e.accounts[accountID]`,
  `\tif !ok {`,
  `\t\treturn SettlementResult{}, ErrInvalidInvoice`,
  `\t}`,
  `\tvar subtotal int64`,
  `\tfor _, it := range items {`,
  `\t\tif it.Units <= 0 || it.UnitPriceCents < 0 {`,
  `\t\t\treturn SettlementResult{}, ErrInvalidInvoice`,
  `\t\t}`,
  `\t\tsubtotal += it.Units * it.UnitPriceCents`,
  `\t}`,
  `\tplatformFee := (subtotal * DefaultPlatformFeeBps) / 10000`,
  `\tvar discount int64`,
  `\tswitch acct.Tier {`,
  `\tcase TierStarter:`,
  `\t\tdiscount = 0`,
  `\tcase TierGrowth:`,
  `\t\tdiscount = (subtotal * 5) / 100`,
  `\tcase TierEnterprise:`,
  `\t\tdiscount = (subtotal * 12) / 100`,
  `\tdefault:`,
  `\t\treturn SettlementResult{}, ErrInvalidTier`,
  `\t}`,
  `\tbeforeCredit := subtotal + platformFee - discount`,
  `\tif beforeCredit < 0 {`,
  `\t\tbeforeCredit = 0`,
  `\t}`,
  `\tcreditApplied := e.ApplyAccountCredit(acct, beforeCredit)`,
  `\ttaxable := beforeCredit - creditApplied`,
  `\tvar tax int64`,
  `\tif !acct.TaxExempt && taxable > 0 {`,
  `\t\ttax = (taxable * e.taxRateBps) / 10000`,
  `\t}`,
  `\tres := SettlementResult{`,
  `\t\tAccountID:        accountID,`,
  `\t\tSubtotalCents:    subtotal,`,
  `\t\tPlatformFeeCents: platformFee,`,
  `\t\tDiscountCents:    discount,`,
  `\t\tCreditApplied:    creditApplied,`,
  `\t\tTaxCents:         tax,`,
  `\t\tFinalDueCents:    taxable + tax,`,
  `\t}`,
  `\te.history[accountID] = append(e.history[accountID], res)`,
  `\treturn res, nil`,
  `}`,
  ``
);

const enginePath = path.join(REPO_DIR, "internal/engine/billing_engine.go");
fs.writeFileSync(enginePath, lines.join("\n"));

fs.writeFileSync(
  path.join(REPO_DIR, "internal/engine/billing_engine_test.go"),
  `package engine

import "testing"

func TestSettleMonthlyInvoiceStarter(t *testing.T) {
\teng := NewBillingEngine(800, []*BillingAccount{
\t\t{ID: "acct-1", Tier: TierStarter, CreditCents: 0, TaxExempt: false},
\t})
\tres, err := eng.SettleMonthlyInvoice("acct-1", []UsageItem{
\t\t{Metric: "api_calls", Units: 100, UnitPriceCents: 100},
\t})
\tif err != nil {
\t\tt.Fatalf("unexpected err: %v", err)
\t}
\tif res.SubtotalCents != 10000 || res.PlatformFeeCents != 150 || res.TaxCents != 812 || res.FinalDueCents != 10962 {
\t\tt.Fatalf("unexpected settlement: %+v", res)
\t}
}
`
);

execFileSync("git", ["init", "-q"], { cwd: REPO_DIR });
execFileSync("git", ["config", "user.email", "bench@layers.local"], { cwd: REPO_DIR });
execFileSync("git", ["config", "user.name", "Benchmark"], { cwd: REPO_DIR });
execFileSync("git", ["add", "."], { cwd: REPO_DIR });
execFileSync("git", ["commit", "-qm", "baseline go-4k"], { cwd: REPO_DIR });
execFileSync("go", ["test", "./..."], { cwd: REPO_DIR, stdio: "inherit" });

const lineCount = fs.readFileSync(enginePath, "utf8").split("\n").length;

for (const arm of ["armA-raw", "armC-layers"]) {
  const wt = path.join(WORKTREES_DIR, "4K-credit-and-annual", arm);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  execFileSync("git", ["worktree", "add", "--detach", "-q", wt, "HEAD"], { cwd: REPO_DIR });
}

console.log(`Created go-4k: internal/engine/billing_engine.go has ${lineCount} lines.`);
