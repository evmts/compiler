import Receipt
import Lean.Data.Json

/-! JSON in, one verdict line per case out. This glue is trusted, not proved. -/

open Lean Receipt

partial def ofJson : Json → J
  | .null => .null
  | .bool b => .bool b
  | .num n => .num n.mantissa n.exponent
  | .str s => .str s
  | .arr xs => .arr (xs.foldr (fun x tl => .cons (ofJson x) tl) .nil)
  | .obj kvs => .obj (kvs.toList.foldr (fun (k, v) tl => .fld k (ofJson v) tl) .nil)

def field (case : Json) (k : String) : Except String J := ofJson <$> case.getObjVal? k

def hooks (case : Json) (k : String) : Except String (List J) := do
  match ← field case k with
  | .arr xs => pure (toL xs)
  | _ => throw s!"{k} must be an array of statements"

/-- With a `functionId` the full specification applies; otherwise only ids and references. -/
def runCase (case : Json) : Except String (Bool × List (String × Json)) := do
  let new ← field case "new"
  match case.getObjVal? "functionId" with
  | .ok fid =>
    let r := report (← hooks case "before") (← hooks case "after") (← fid.getInt?)
      (← field case "old") new
    pure (r.ok, [("exact", r.exact), ("erases", r.erases), ("unique", r.unique),
      ("refs", r.refs), ("covered", r.covered)])
  | .error _ =>
    let u := uniqueB new
    let r := everywhere refsHere new
    pure (u && r, [("unique", u), ("refs", r)])

def main (args : List String) : IO UInt32 := do
  let [path] := args | IO.eprintln "usage: receipt cases.jsonl"; return 2
  let mut code : UInt32 := 0
  for line in ← IO.FS.lines path do
    if line.trimAscii.isEmpty then continue
    let result := do
      let case ← Json.parse line
      let name ← case.getObjValAs? String "name"
      let (ok, parts) ← runCase case
      pure (ok, Json.mkObj ([("name", Json.str name), ("ok", Json.bool ok)] ++ parts))
    match result with
    | .ok (ok, verdict) =>
      IO.println verdict.compress
      unless ok do code := max code 1
    | .error e => IO.eprintln s!"malformed case: {e}"; code := 2
  return code
