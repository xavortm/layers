# 02 — Syntax & Storage on Disk

How do you represent 3D code when filesystems, terminals, and Git are 2D?

## Option A: Layered Text Format (Git-friendly, single file per module)

A normal text file with explicit layer blocks per symbol, paired with a CLI/LSP that projects only the requested Z-depths.

```text
fn transfer(from: AccountId, to: AccountId, amount: Money) -> Result<Receipt, TransferErr>
  effects [DB.Write, Audit.Log]
  requires amount > 0

  @impl {
    step "load accounts" -> (src, dst) {
      let src = db.get(from)?;
      let dst = db.get(to)?;
      (src, dst)
    }
    step "verify balance" {
      if src.balance < amount { return Err(InsufficientFunds); }
    }
    step "apply ledger entries" -> entry {
      db.move(src, dst, amount)?
    }
    step "emit receipt" -> Receipt {
      Ok(Receipt::from(entry))
    }
  }

  @ops {
    retry(max: 3, on: DB.Conflict)
    trace("ledger.transfer", fields: [from, to])
  }

  @test {
    expect transfer(a, b, 0) == Err(InvalidAmount)
    expect transfer(rich, poor, 50).is_ok()
  }

  @why {
    "Must debit before credit to match legacy ledger lock ordering (INC-402)."
  }
```
*(Viewing `Z=1` projects only the `step` headers—`load accounts -> (src, dst)`, `verify balance`, etc.—without loading the bodies.)*

- **Pros:** Works with Git, grep, any editor; zero migration barrier.
- **Cons:** Opening the raw file still shows all layers unless you use the `layers` viewer/CLI.

## Option B: Directory-as-Module (One File per Layer)

Each module is a folder:
```text
ledger/
  contract.ly   # Z=0
  flow.ly       # Z=1
  impl.ly       # Z=2
  ops.ly        # Z=3
  test.ly       # Z=4
  why.md        # Z=5
```

- **Pros:** Even naive tools (`cat`, `read_file`) can read a single Z-layer natively!
- **Cons:** Editing one function touches multiple files; easy to lose symbol alignment without tooling.

## Option C: Graph / Database-Native (Unison / AST Store)

Code is stored as structured nodes (JSON/SQLite/content-addressed AST), and text files are just *views/projections* generated on demand.

- **Pros:** True 3D—no 2D serialization compromises; exact symbol-level queries & edits.
- **Cons:** Breaks standard Git diff/PR workflows unless paired with a canonical text export.

## Open Questions

- [ ] Which storage model feels best for a PoC: **Option A** (single file + projection CLI), **Option B** (layer files), or **Option C** (structured AST store)?
- [ ] Should `layers` be a **brand new toy language** (compiles to JS/Python/Wasm/interpreter), or a **layered wrapper/transpiler** over an existing language (e.g., TypeScript or Python)?
