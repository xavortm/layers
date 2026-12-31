import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const REPO_DIR = path.join(ROOT, "benchmarks", "repos", "go-erp");
const WORKTREES_DIR = path.join(ROOT, "benchmarks", "worktrees-go");

fs.rmSync(REPO_DIR, { recursive: true, force: true });
fs.rmSync(WORKTREES_DIR, { recursive: true, force: true });

for (const sub of [
  "internal/models",
  "internal/inventory",
  "internal/pricing",
  "internal/orders",
  "internal/billing",
  "internal/api",
  "internal/reporting",
]) {
  fs.mkdirSync(path.join(REPO_DIR, sub), { recursive: true });
}

fs.writeFileSync(
  path.join(REPO_DIR, "go.mod"),
  `module example.com/goerp

go 1.22
`
);

// --- 1. internal/models/models.go (~850 LOC) ---
const modelLines = [
  `package models`,
  ``,
  `import "errors"`,
  ``,
  `var (`,
  `\tErrNotFound         = errors.New("not found")`,
  `\tErrInvalidOrder     = errors.New("invalid order")`,
  `\tErrOutOfStock       = errors.New("out of stock")`,
  `\tErrInvalidCoupon    = errors.New("invalid coupon")`,
  `\tErrAlreadyRefunded  = errors.New("order already refunded")`,
  `\tErrPaymentFailed    = errors.New("payment failed")`,
  `)`,
  ``,
  `type OrderStatus string`,
  ``,
  `const (`,
  `\tStatusPending   OrderStatus = "PENDING"`,
  `\tStatusConfirmed OrderStatus = "CONFIRMED"`,
  `\tStatusShipped   OrderStatus = "SHIPPED"`,
  `\tStatusRefunded  OrderStatus = "REFUNDED"`,
  `\tStatusCancelled OrderStatus = "CANCELLED"`,
  `)`,
  ``,
  `type LineItem struct {`,
  `\tSKU           string`,
  `\tQuantity      int`,
  `\tUnitPriceCents int64`,
  `}`,
  ``,
  `type Order struct {`,
  `\tID            string`,
  `\tCustomerID    string`,
  `\tItems         []LineItem`,
  `\tCouponCode    string`,
  `\tSubtotalCents int64`,
  `\tDiscountCents int64`,
  `\tTaxCents      int64`,
  `\tTotalCents    int64`,
  `\tStatus        OrderStatus`,
  `\tCorrelationID string`,
  `}`,
  ``,
  `type StockRecord struct {`,
  `\tSKU       string`,
  `\tAvailable int`,
  `\tReserved  int`,
  `}`,
  ``,
  `type Invoice struct {`,
  `\tID         string`,
  `\tOrderID    string`,
  `\tAmountCents int64`,
  `\tRefunded   bool`,
  `}`,
  ``,
  `type InventoryStore interface {`,
  `\tGetStock(sku string) (StockRecord, bool)`,
  `\tReserveStock(sku string, qty int) error`,
  `\tRestockItem(sku string, qty int) error`,
  `}`,
  ``,
];

// Add realistic domain validation & helper structs/functions (~800 LOC)
for (let i = 1; i <= 40; i++) {
  modelLines.push(
    `// DomainRule${i} represents compliance policy #${i} for order auditing.`,
    `type DomainRule${i} struct {`,
    `\tCode        string`,
    `\tMaxCents    int64`,
    `\tRequireAuth bool`,
    `\tRegion      string`,
    `}`,
    ``,
    `// EvaluateRule${i} checks whether an order satisfies compliance policy #${i}.`,
    `func (r DomainRule${i}) EvaluateRule${i}(o *Order) bool {`,
    `\tif o == nil {`,
    `\t\treturn false`,
    `\t}`,
    `\tif r.MaxCents > 0 && o.TotalCents > r.MaxCents {`,
    `\t\treturn false`,
    `\t}`,
    `\tif r.RequireAuth && o.CustomerID == "" {`,
    `\t\treturn false`,
    `\t}`,
    `\treturn len(o.Items) > 0`,
    `}`,
    ``
  );
}
fs.writeFileSync(path.join(REPO_DIR, "internal/models/models.go"), modelLines.join("\n"));

// --- 2. internal/inventory/inventory.go (~1,500 LOC) ---
const invLines = [
  `package inventory`,
  ``,
  `import (`,
  `\t"fmt"`,
  `\t"sync"`,
  `\t"example.com/goerp/internal/models"`,
  `)`,
  ``,
  `type Warehouse struct {`,
  `\tmu    sync.RWMutex`,
  `\tstock map[string]*models.StockRecord`,
  `\tlogs  []string`,
  `}`,
  ``,
  `func NewWarehouse(initial []models.StockRecord) *Warehouse {`,
  `\tm := make(map[string]*models.StockRecord, len(initial))`,
  `\tfor _, r := range initial {`,
  `\t\tcp := r`,
  `\t\tm[r.SKU] = &cp`,
  `\t}`,
  `\treturn &Warehouse{stock: m}`,
  `}`,
  ``,
  `func (w *Warehouse) GetStock(sku string) (models.StockRecord, bool) {`,
  `\tw.mu.RLock()`,
  `\tdefer w.mu.RUnlock()`,
  `\trec, ok := w.stock[sku]`,
  `\tif !ok {`,
  `\t\treturn models.StockRecord{}, false`,
  `\t}`,
  `\treturn *rec, true`,
  `}`,
  ``,
  `func (w *Warehouse) ReserveStock(sku string, qty int) error {`,
  `\tif qty <= 0 {`,
  `\t\treturn models.ErrInvalidOrder`,
  `\t}`,
  `\tw.mu.Lock()`,
  `\tdefer w.mu.Unlock()`,
  `\trec, ok := w.stock[sku]`,
  `\tif !ok || rec.Available < qty {`,
  `\t\treturn models.ErrOutOfStock`,
  `\t}`,
  `\trec.Available -= qty`,
  `\trec.Reserved += qty`,
  `\tw.logs = append(w.logs, fmt.Sprintf("reserve:%s:%d", sku, qty))`,
  `\treturn nil`,
  `}`,
  ``,
  `// RestockItem returns refunded/cancelled units back to Available stock and decrements Reserved.`,
  `func (w *Warehouse) RestockItem(sku string, qty int) error {`,
  `\tif qty <= 0 {`,
  `\t\treturn models.ErrInvalidOrder`,
  `\t}`,
  `\tw.mu.Lock()`,
  `\tdefer w.mu.Unlock()`,
  `\trec, ok := w.stock[sku]`,
  `\tif !ok {`,
  `\t\treturn models.ErrNotFound`,
  `\t}`,
  `\t// BUG (for Task G3): accidentally subtracts qty from Available instead of adding it, and forgets to decrement Reserved!`,
  `\trec.Available -= qty`,
  `\tw.logs = append(w.logs, fmt.Sprintf("restock:%s:%d", sku, qty))`,
  `\treturn nil`,
  `}`,
  ``,
];

for (let i = 1; i <= 65; i++) {
  invLines.push(
    `// AuditZone${i} computes warehouse bin utilization for storage zone ${i}.`,
    `func (w *Warehouse) AuditZone${i}(skuPrefix string, threshold int) (int, error) {`,
    `\tw.mu.RLock()`,
    `\tdefer w.mu.RUnlock()`,
    `\tcount := 0`,
    `\tfor sku, rec := range w.stock {`,
    `\t\tif len(sku) >= len(skuPrefix) && sku[:len(skuPrefix)] == skuPrefix {`,
    `\t\t\tif rec.Available < threshold {`,
    `\t\t\t\tcount++`,
    `\t\t\t}`,
    `\t\t}`,
    `\t}`,
    `\tif count < 0 {`,
    `\t\treturn 0, fmt.Errorf("invalid zone %d count", ${i})`,
    `\t}`,
    `\treturn count, nil`,
    `}`,
    ``
  );
}
fs.writeFileSync(path.join(REPO_DIR, "internal/inventory/inventory.go"), invLines.join("\n"));

// --- 3. internal/pricing/pricing.go (~1,600 LOC) ---
const priceLines = [
  `package pricing`,
  ``,
  `import (`,
  `\t"fmt"`,
  `\t"example.com/goerp/internal/models"`,
  `)`,
  ``,
  `const DefaultTaxRateBps int64 = 800 // 8%`,
  ``,
  `type Calculator struct {`,
  `\ttaxRateBps int64`,
  `}`,
  ``,
  `func NewCalculator(taxRateBps int64) *Calculator {`,
  `\tif taxRateBps <= 0 {`,
  `\t\ttaxRateBps = DefaultTaxRateBps`,
  `\t}`,
  `\treturn &Calculator{taxRateBps: taxRateBps}`,
  `}`,
  ``,
  `func (c *Calculator) ComputeSubtotal(items []models.LineItem) int64 {`,
  `\tvar sum int64`,
  `\tfor _, it := range items {`,
  `\t\tsum += int64(it.Quantity) * it.UnitPriceCents`,
  `\t}`,
  `\treturn sum`,
  `}`,
  ``,
  `// CalculateDiscount computes promotional discount cents for a given subtotal and coupon code.`,
  `func (c *Calculator) CalculateDiscount(subtotalCents int64, couponCode string) (int64, error) {`,
  `\tif couponCode == "" {`,
  `\t\treturn 0, nil`,
  `\t}`,
  `\t// Currently only supports WELCOME10 (10% off).`,
  `\tif couponCode == "WELCOME10" {`,
  `\t\treturn (subtotalCents * 10) / 100, nil`,
  `\t}`,
  `\treturn 0, models.ErrInvalidCoupon`,
  `}`,
  ``,
  `func (c *Calculator) ComputeTax(taxableCents int64) int64 {`,
  `\tif taxableCents <= 0 {`,
  `\t\treturn 0`,
  `\t}`,
  `\treturn (taxableCents * c.taxRateBps) / 10000`,
  `}`,
  ``,
];

for (let i = 1; i <= 70; i++) {
  priceLines.push(
    `// TieredQuote${i} estimates regional wholesale quote for pricing tier ${i}.`,
    `func (c *Calculator) TieredQuote${i}(items []models.LineItem, regionBps int64) (int64, error) {`,
    `\tif len(items) == 0 {`,
    `\t\treturn 0, fmt.Errorf("empty items for tier %d", ${i})`,
    `\t}`,
    `\tsub := c.ComputeSubtotal(items)`,
    `\tif sub <= 0 {`,
    `\t\treturn 0, models.ErrInvalidOrder`,
    `\t}`,
    `\tadj := (sub * regionBps) / 10000`,
    `\ttotal := sub + adj + c.ComputeTax(sub+adj)`,
    `\tif total < 0 {`,
    `\t\ttotal = 0`,
    `\t}`,
    `\treturn total, nil`,
    `}`,
    ``
  );
}
fs.writeFileSync(path.join(REPO_DIR, "internal/pricing/pricing.go"), priceLines.join("\n"));

// --- 4. internal/billing/billing_service.go (~1,600 LOC) ---
const billLines = [
  `package billing`,
  ``,
  `import (`,
  `\t"fmt"`,
  `\t"sync"`,
  `\t"example.com/goerp/internal/models"`,
  `)`,
  ``,
  `type BillingService struct {`,
  `\tmu       sync.RWMutex`,
  `\tinvoices map[string]*models.Invoice`,
  `\tseq      int`,
  `}`,
  ``,
  `func NewBillingService() *BillingService {`,
  `\treturn &BillingService{invoices: make(map[string]*models.Invoice)}`,
  `}`,
  ``,
  `func (b *BillingService) ChargeOrder(orderID string, amountCents int64) (*models.Invoice, error) {`,
  `\tif amountCents < 0 {`,
  `\t\treturn nil, models.ErrPaymentFailed`,
  `\t}`,
  `\tb.mu.Lock()`,
  `\tdefer b.mu.Unlock()`,
  `\tb.seq++`,
  `\tinv := &models.Invoice{`,
  `\t\tID:          fmt.Sprintf("inv-%d", b.seq),`,
  `\t\tOrderID:     orderID,`,
  `\t\tAmountCents: amountCents,`,
  `\t}`,
  `\tb.invoices[orderID] = inv`,
  `\treturn inv, nil`,
  `}`,
  ``,
  `func (b *BillingService) RefundInvoice(orderID string) error {`,
  `\tb.mu.Lock()`,
  `\tdefer b.mu.Unlock()`,
  `\tinv, ok := b.invoices[orderID]`,
  `\tif !ok {`,
  `\t\treturn models.ErrNotFound`,
  `\t}`,
  `\tif inv.Refunded {`,
  `\t\treturn models.ErrAlreadyRefunded`,
  `\t}`,
  `\tinv.Refunded = true`,
  `\treturn nil`,
  `}`,
  ``,
  `func (b *BillingService) GetInvoice(orderID string) (*models.Invoice, bool) {`,
  `\tb.mu.RLock()`,
  `\tdefer b.mu.RUnlock()`,
  `\tinv, ok := b.invoices[orderID]`,
  `\treturn inv, ok`,
  `}`,
  ``,
];

for (let i = 1; i <= 70; i++) {
  billLines.push(
    `// ReconcileLedgerBatch${i} reconciles settlement batch ${i} against stored invoices.`,
    `func (b *BillingService) ReconcileLedgerBatch${i}(minCents int64) (int64, error) {`,
    `\tb.mu.RLock()`,
    `\tdefer b.mu.RUnlock()`,
    `\tvar sum int64`,
    `\tfor _, inv := range b.invoices {`,
    `\t\tif !inv.Refunded && inv.AmountCents >= minCents {`,
    `\t\t\tsum += inv.AmountCents`,
    `\t\t}`,
    `\t}`,
    `\tif sum < 0 {`,
    `\t\treturn 0, fmt.Errorf("negative batch %d sum", ${i})`,
    `\t}`,
    `\treturn sum, nil`,
    `}`,
    ``
  );
}
fs.writeFileSync(path.join(REPO_DIR, "internal/billing/billing_service.go"), billLines.join("\n"));

// --- 5. internal/orders/order_service.go (~2,200 LOC) ---
const orderLines = [
  `package orders`,
  ``,
  `import (`,
  `\t"fmt"`,
  `\t"sync"`,
  `\t"example.com/goerp/internal/billing"`,
  `\t"example.com/goerp/internal/models"`,
  `\t"example.com/goerp/internal/pricing"`,
  `)`,
  ``,
  `type OrderService struct {`,
  `\tmu        sync.RWMutex`,
  `\tinventory models.InventoryStore`,
  `\tpricing   *pricing.Calculator`,
  `\tbilling   *billing.BillingService`,
  `\torders    map[string]*models.Order`,
  `\tseq       int`,
  `}`,
  ``,
  `func NewOrderService(inv models.InventoryStore, calc *pricing.Calculator, bill *billing.BillingService) *OrderService {`,
  `\treturn &OrderService{`,
  `\t\tinventory: inv,`,
  `\t\tpricing:   calc,`,
  `\t\tbilling:   bill,`,
  `\t\torders:    make(map[string]*models.Order),`,
  `\t}`,
  `}`,
  ``,
  `func (s *OrderService) GetOrder(id string) (*models.Order, bool) {`,
  `\ts.mu.RLock()`,
  `\tdefer s.mu.RUnlock()`,
  `\to, ok := s.orders[id]`,
  `\treturn o, ok`,
  `}`,
  ``,
];

// Put 90 methods BEFORE PlaceOrder and RefundOrder so they live deep in a 2,200 LOC file!
for (let i = 1; i <= 90; i++) {
  orderLines.push(
    `// ComputeOrderMetric${i} aggregates operational KPI #${i} across confirmed orders.`,
    `func (s *OrderService) ComputeOrderMetric${i}(customerFilter string) (int64, error) {`,
    `\ts.mu.RLock()`,
    `\tdefer s.mu.RUnlock()`,
    `\tvar total int64`,
    `\tfor _, o := range s.orders {`,
    `\t\tif customerFilter != "" && o.CustomerID != customerFilter {`,
    `\t\t\tcontinue`,
    `\t\t}`,
    `\t\tif o.Status == models.StatusConfirmed || o.Status == models.StatusShipped {`,
    `\t\t\ttotal += o.TotalCents`,
    `\t\t}`,
    `\t}`,
    `\tif total < 0 {`,
    `\t\treturn 0, fmt.Errorf("negative metric %d", ${i})`,
    `\t}`,
    `\treturn total, nil`,
    `}`,
    ``
  );
}

orderLines.push(
  `// PlaceOrder validates items, reserves inventory, computes pricing/discounts, charges billing, and persists the order.`,
  `func (s *OrderService) PlaceOrder(customerID string, items []models.LineItem, couponCode string) (*models.Order, error) {`,
  `\tif customerID == "" || len(items) == 0 {`,
  `\t\treturn nil, models.ErrInvalidOrder`,
  `\t}`,
  `\tfor _, it := range items {`,
  `\t\tif it.Quantity <= 0 || it.UnitPriceCents < 0 {`,
  `\t\t\treturn nil, models.ErrInvalidOrder`,
  `\t\t}`,
  `\t}`,
  `\tsubtotal := s.pricing.ComputeSubtotal(items)`,
  `\tdiscount, err := s.pricing.CalculateDiscount(subtotal, couponCode)`,
  `\tif err != nil {`,
  `\t\treturn nil, err`,
  `\t}`,
  `\ttaxable := subtotal - discount`,
  `\tif taxable < 0 {`,
  `\t\ttaxable = 0`,
  `\t}`,
  `\ttax := s.pricing.ComputeTax(taxable)`,
  `\ttotal := taxable + tax`,
  ``,
  `\tfor _, it := range items {`,
  `\t\tif err := s.inventory.ReserveStock(it.SKU, it.Quantity); err != nil {`,
  `\t\t\treturn nil, err`,
  `\t\t}`,
  `\t}`,
  ``,
  `\ts.mu.Lock()`,
  `\ts.seq++`,
  `\torderID := fmt.Sprintf("ord-%d", s.seq)`,
  `\ts.mu.Unlock()`,
  ``,
  `\tif _, err := s.billing.ChargeOrder(orderID, total); err != nil {`,
  `\t\treturn nil, err`,
  `\t}`,
  ``,
  `\torder := &models.Order{`,
  `\t\tID:            orderID,`,
  `\t\tCustomerID:    customerID,`,
  `\t\tItems:         append([]models.LineItem(nil), items...),`,
  `\t\tCouponCode:    couponCode,`,
  `\t\tSubtotalCents: subtotal,`,
  `\t\tDiscountCents: discount,`,
  `\t\tTaxCents:      tax,`,
  `\t\tTotalCents:    total,`,
  `\t\tStatus:        models.StatusConfirmed,`,
  `\t}`,
  `\ts.mu.Lock()`,
  `\ts.orders[orderID] = order`,
  `\ts.mu.Unlock()`,
  `\treturn order, nil`,
  `}`,
  ``,
  `// RefundOrder refunds the invoice, restocks all order line items, and marks the order REFUNDED.`,
  `func (s *OrderService) RefundOrder(orderID string) (*models.Order, error) {`,
  `\ts.mu.Lock()`,
  `\torder, ok := s.orders[orderID]`,
  `\tif !ok {`,
  `\t\ts.mu.Unlock()`,
  `\t\treturn nil, models.ErrNotFound`,
  `\t}`,
  `\tif order.Status == models.StatusRefunded {`,
  `\t\ts.mu.Unlock()`,
  `\t\treturn nil, models.ErrAlreadyRefunded`,
  `\t}`,
  `\ts.mu.Unlock()`,
  ``,
  `\tif err := s.billing.RefundInvoice(orderID); err != nil {`,
  `\t\treturn nil, err`,
  `\t}`,
  `\tfor _, it := range order.Items {`,
  `\t\tif err := s.inventory.RestockItem(it.SKU, it.Quantity); err != nil {`,
  `\t\t\treturn nil, err`,
  `\t\t}`,
  `\t}`,
  `\ts.mu.Lock()`,
  `\torder.Status = models.StatusRefunded`,
  `\ts.mu.Unlock()`,
  `\treturn order, nil`,
  `}`,
  ``
);
fs.writeFileSync(path.join(REPO_DIR, "internal/orders/order_service.go"), orderLines.join("\n"));

// --- 6. internal/orders/order_service_test.go ---
fs.writeFileSync(
  path.join(REPO_DIR, "internal/orders/order_service_test.go"),
  `package orders

import (
\t"testing"
\t"example.com/goerp/internal/billing"
\t"example.com/goerp/internal/inventory"
\t"example.com/goerp/internal/models"
\t"example.com/goerp/internal/pricing"
)

func setupTestService() (*OrderService, *inventory.Warehouse, *billing.BillingService) {
\twh := inventory.NewWarehouse([]models.StockRecord{
\t\t{SKU: "SKU-WIDGET", Available: 50, Reserved: 0},
\t\t{SKU: "SKU-GADGET", Available: 20, Reserved: 0},
\t})
\tcalc := pricing.NewCalculator(800)
\tbill := billing.NewBillingService()
\treturn NewOrderService(wh, calc, bill), wh, bill
}

func TestPlaceOrderBasic(t *testing.T) {
\tsvc, wh, _ := setupTestService()
\tord, err := svc.PlaceOrder("cust-1", []models.LineItem{
\t\t{SKU: "SKU-WIDGET", Quantity: 2, UnitPriceCents: 1000},
\t}, "")
\tif err != nil {
\t\tt.Fatalf("PlaceOrder failed: %v", err)
\t}
\tif ord.SubtotalCents != 2000 || ord.TaxCents != 160 || ord.TotalCents != 2160 {
\t\tt.Fatalf("unexpected totals: %+v", ord)
\t}
\trec, _ := wh.GetStock("SKU-WIDGET")
\tif rec.Available != 48 || rec.Reserved != 2 {
\t\tt.Fatalf("unexpected stock: %+v", rec)
\t}
}

func TestPlaceOrderWelcomeCoupon(t *testing.T) {
\tsvc, _, _ := setupTestService()
\tord, err := svc.PlaceOrder("cust-2", []models.LineItem{
\t\t{SKU: "SKU-WIDGET", Quantity: 1, UnitPriceCents: 5000},
\t}, "WELCOME10")
\tif err != nil {
\t\tt.Fatalf("PlaceOrder failed: %v", err)
\t}
\tif ord.DiscountCents != 500 {
\t\tt.Fatalf("expected 500 discount, got %d", ord.DiscountCents)
\t}
}
`
);

// --- 7. internal/api/handlers.go (~1,600 LOC with 4 callers of PlaceOrder + 1 caller of RefundOrder) ---
const apiLines = [
  `package api`,
  ``,
  `import (`,
  `\t"fmt"`,
  `\t"example.com/goerp/internal/models"`,
  `\t"example.com/goerp/internal/orders"`,
  `)`,
  ``,
  `type APIHandler struct {`,
  `\torders *orders.OrderService`,
  `}`,
  ``,
  `func NewAPIHandler(o *orders.OrderService) *APIHandler {`,
  `\treturn &APIHandler{orders: o}`,
  `}`,
  ``,
  `func (h *APIHandler) HandleCreateOrder(customerID string, items []models.LineItem, coupon string) (*models.Order, error) {`,
  `\treturn h.orders.PlaceOrder(customerID, items, coupon)`,
  `}`,
  ``,
  `func (h *APIHandler) HandleExpressCheckout(customerID string, sku string, unitCents int64) (*models.Order, error) {`,
  `\treturn h.orders.PlaceOrder(customerID, []models.LineItem{{SKU: sku, Quantity: 1, UnitPriceCents: unitCents}}, "")`,
  `}`,
  ``,
  `func (h *APIHandler) HandleReorder(customerID string, prevOrderID string) (*models.Order, error) {`,
  `\tprev, ok := h.orders.GetOrder(prevOrderID)`,
  `\tif !ok {`,
  `\t\treturn nil, models.ErrNotFound`,
  `\t}`,
  `\treturn h.orders.PlaceOrder(customerID, prev.Items, prev.CouponCode)`,
  `}`,
  ``,
  `func (h *APIHandler) HandleRefundOrder(orderID string) (*models.Order, error) {`,
  `\treturn h.orders.RefundOrder(orderID)`,
  `}`,
  ``,
];

for (let i = 1; i <= 70; i++) {
  apiLines.push(
    `// HandleHealthProbe${i} checks subsystem ${i} readiness for gateway monitoring.`,
    `func (h *APIHandler) HandleHealthProbe${i}(region string) (string, error) {`,
    `\tif region == "" {`,
    `\t\treturn "", fmt.Errorf("missing region for probe %d", ${i})`,
    `\t}`,
    `\tif h.orders == nil {`,
    `\t\treturn "", models.ErrNotFound`,
    `\t}`,
    `\treturn fmt.Sprintf("ok:%s:probe-%d", region, ${i}), nil`,
    `}`,
    ``
  );
}
fs.writeFileSync(path.join(REPO_DIR, "internal/api/handlers.go"), apiLines.join("\n"));

// --- 8. internal/api/handlers_test.go ---
fs.writeFileSync(
  path.join(REPO_DIR, "internal/api/handlers_test.go"),
  `package api_test

import (
\t"testing"
\t"example.com/goerp/internal/api"
\t"example.com/goerp/internal/billing"
\t"example.com/goerp/internal/inventory"
\t"example.com/goerp/internal/models"
\t"example.com/goerp/internal/orders"
\t"example.com/goerp/internal/pricing"
)

func TestAPIExpressCheckoutAndReorder(t *testing.T) {
\twh := inventory.NewWarehouse([]models.StockRecord{
\t\t{SKU: "SKU-WIDGET", Available: 30, Reserved: 0},
\t})
\tsvc := orders.NewOrderService(wh, pricing.NewCalculator(800), billing.NewBillingService())
\th := api.NewAPIHandler(svc)

\to1, err := h.HandleExpressCheckout("cust-api", "SKU-WIDGET", 1500)
\tif err != nil {
\t\tt.Fatalf("express checkout failed: %v", err)
\t}
\to2, err := h.HandleReorder("cust-api", o1.ID)
\tif err != nil {
\t\tt.Fatalf("reorder failed: %v", err)
\t}
\tif o2.TotalCents != o1.TotalCents {
\t\tt.Fatalf("expected matching totals: %d vs %d", o2.TotalCents, o1.TotalCents)
\t}
}
`
);

// --- 9. internal/reporting/analytics.go (~1,600 LOC) ---
const repLines = [
  `package reporting`,
  ``,
  `import (`,
  `\t"fmt"`,
  `\t"example.com/goerp/internal/models"`,
  `)`,
  ``,
  `type AnalyticsEngine struct {`,
  `\tregion string`,
  `}`,
  ``,
  `func NewAnalyticsEngine(region string) *AnalyticsEngine {`,
  `\treturn &AnalyticsEngine{region: region}`,
  `}`,
  ``,
];

for (let i = 1; i <= 70; i++) {
  repLines.push(
    `// GenerateCohortReport${i} summarizes cohort ${i} gross margin across orders.`,
    `func (a *AnalyticsEngine) GenerateCohortReport${i}(orders []*models.Order) (string, int64) {`,
    `\tvar gross int64`,
    `\tfor _, o := range orders {`,
    `\t\tif o != nil && o.Status != models.StatusCancelled {`,
    `\t\t\tgross += o.TotalCents`,
    `\t\t}`,
    `\t}`,
    `\treturn fmt.Sprintf("%s-cohort-%d", a.region, ${i}), gross`,
    `}`,
    ``
  );
}
fs.writeFileSync(path.join(REPO_DIR, "internal/reporting/analytics.go"), repLines.join("\n"));

// Initialize git repo & commit baseline
execFileSync("git", ["init", "-q"], { cwd: REPO_DIR });
execFileSync("git", ["config", "user.email", "bench@layers.local"], { cwd: REPO_DIR });
execFileSync("git", ["config", "user.name", "Benchmark"], { cwd: REPO_DIR });
execFileSync("git", ["add", "."], { cwd: REPO_DIR });
execFileSync("git", ["commit", "-qm", "baseline go-erp"], { cwd: REPO_DIR });

// Verify baseline `go test ./...` passes
execFileSync("go", ["test", "./..."], { cwd: REPO_DIR, stdio: "inherit" });

// Count total LOC
let totalLines = 0;
let fileCount = 0;
const walk = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.name === ".git") continue;
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith(".go")) {
      fileCount++;
      totalLines += fs.readFileSync(p, "utf8").split("\n").length;
    }
  }
};
walk(REPO_DIR);

// Create isolated worktrees for 3 tasks x 2 arms
const tasks = ["G1-coupon", "G2-correlation-refactor", "G3-refund-stock-bug"];
const arms = ["armA-raw", "armC-layers"];
for (const task of tasks) {
  for (const arm of arms) {
    const wt = path.join(WORKTREES_DIR, task, arm);
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    execFileSync("git", ["worktree", "add", "--detach", "-q", wt, "HEAD"], { cwd: REPO_DIR });
  }
}

console.log(`Created go-erp: ${fileCount} Go files, ${totalLines} LOC, and 6 isolated worktrees.`);
