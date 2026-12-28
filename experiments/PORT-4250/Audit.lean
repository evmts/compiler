import Receipt

/-! Fails the build if a theorem gains an axiom, or if the checker stops telling a correct
rewrite of `{ x; if (c) return; }` from a broken one. -/
open Receipt J

/-- info: 'Receipt.check_sound' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in #print axioms check_sound
/-- info: 'Receipt.erase_instrument' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms erase_instrument
/-- info: 'Receipt.renum_unique' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms renum_unique

namespace Audit

def list : List J → J := fun xs => arr (prepend xs nil)
def node (id : Int) (kind : String) (rest : J := nil) : J :=
  obj (fld "id" (num id 0) (fld "nodeType" (str kind) rest))
def fn (body : List J) : J :=
  node 9 "FunctionDefinition" (fld "body" (node 8 "Block" (fld "statements" (list body) nil)) nil)
def ret : J := node 2 "Return" (fld "src" (str "1:1:0") nil)
def hook (id : Int) : J := node id "ExpressionStatement"
def block (id : Int) (xs : List J) : J :=
  obj (fld "id" (num id 0) (fld "nodeType" (str "Block")
    (fld "src" (str "1:1:0") (fld "statements" (list xs) nil))))
def cond (body : J) : J := node 3 "IfStatement" (fld "trueBody" body nil)
def x : J := node 1 "PlaceholderStatement"

def old : J := fn [x, cond ret]
def ok (new : J) : Bool := check [hook 0] [hook 0] 9 old new

#guard ok (fn [hook 10, x, cond (block 11 [hook 12, ret]), hook 13])
-- The return path lost its hook.
#guard !ok (fn [hook 10, x, cond ret, hook 13])
-- The hook runs after the return.
#guard !ok (fn [hook 10, x, cond (block 11 [ret, hook 12]), hook 13])
-- The fallthrough hook is missing.
#guard !ok (fn [hook 10, x, cond (block 11 [hook 12, ret])])
-- Two added nodes share an id.
#guard !ok (fn [hook 10, x, cond (block 11 [hook 12, ret]), hook 12])
-- An original statement was dropped.
#guard !ok (fn [hook 10, cond (block 11 [hook 12, ret]), hook 13])
-- A statement nobody asked for was added.
#guard !ok (fn [hook 10, x, node 14 "RevertStatement", cond (block 11 [hook 12, ret]), hook 13])

end Audit
