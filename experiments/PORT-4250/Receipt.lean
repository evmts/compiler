import CompilerSpec
set_option warningAsError true

/-!
Checks one before/after pair of real solc ASTs and proves what a pass means.

* `check_sound` is about the ACTUAL output JSON it was given, whatever produced it.
* `erase_instrument` and `renum_unique` are about the Lean MODEL, for every tree.
* Nothing here is a proof about the Rust source or about EVM execution.
-/
namespace Receipt

/-- JSON as one inductive, so structural recursion and induction stay simple.
`nil`/`cons` are array cells and `fld` is an object cell. -/
inductive J
  | null
  | bool (b : Bool)
  | num (mantissa : Int) (exponent : Nat)
  | str (s : String)
  | nil
  | cons (hd tl : J)
  | fld (key : String) (value tl : J)
  | arr (items : J)
  | obj (fields : J)
  deriving DecidableEq, Repr, Inhabited

open J

def get (k : String) : J → Option J
  | fld k' v tl => if k' = k then some v else get k tl
  | _ => none

def attr (k : String) : J → Option J
  | obj fs => get k fs
  | _ => none

def idOf (x : J) : Option Int :=
  match attr "id" x with
  | some (num m 0) => some m
  | _ => none

def isKind (k : String) (x : J) : Bool := attr "nodeType" x == some (str k)
def isRet : J → Bool := isKind "Return"
def isBlock (x : J) : Bool := isKind "Block" x || isKind "UncheckedBlock" x

def toL : J → List J
  | cons x tl => x :: toL tl
  | _ => []

def prepend : List J → J → J
  | [], tl => tl
  | x :: xs, tl => cons x (prepend xs tl)

def allIds : J → List Int
  | obj fs => (idOf (obj fs)).toList ++ allIds fs
  | arr xs => allIds xs
  | cons a b => allIds a ++ allIds b
  | fld _ a b => allIds a ++ allIds b
  | _ => []

/-- Same starting point as `utils::max_id`: zero, then every numeric `id`. -/
def maxId (x : J) : Int := (allIds x).foldl max 0

/-! ## What may differ, and what may not -/

/-- Forget node ids, and the `assignments` lists that merely repeat ids. -/
def strip (node : Bool) : J → J
  | fld k v tl =>
    if (node && k == "id") || k == "assignments" then strip node tl
    else fld k (strip false v) (strip node tl)
  | obj fs => obj (strip (attr "nodeType" (obj fs)).isSome fs)
  | arr xs => arr (strip false xs)
  | cons a b => cons (strip false a) (strip false b)
  | x => x

/-- A node the tool added: its id is above every id of the original. -/
def fresh (hi : Int) (x : J) : Bool :=
  match idOf x with
  | some i => decide (hi < i)
  | none => false

/-- Undo a synthetic `{ stmt }` wrapper. -/
def unwrap (x : J) : J :=
  match attr "statements" x with
  | some (arr (cons s nil)) => s
  | _ => null

/-- Delete everything that was added: added list elements go, added wrappers are undone. -/
def erase (hi : Int) : J → J
  | cons a b => if fresh hi a then erase hi b else cons (erase hi a) (erase hi b)
  | fld k v tl =>
    fld k (if fresh hi v then unwrap (erase hi v) else erase hi v) (erase hi tl)
  | arr xs => arr (erase hi xs)
  | obj fs => obj (erase hi fs)
  | x => x

/-! ## Reference instrumenter (model of `inject_edges`, ids aside) -/

inductive Mode
  | keep | stmt | branch | seqArr | seq | clauseArr | clauses | clause
  | fields (kind : Option J)

/-- Which child of which statement holds nested statements. -/
def fieldMode (kind : Option J) (k : String) : Mode :=
  match kind, k with
  | some (str "Block"), "statements" => .seqArr
  | some (str "UncheckedBlock"), "statements" => .seqArr
  | some (str "IfStatement"), "trueBody" => .branch
  | some (str "IfStatement"), "falseBody" => .branch
  | some (str "WhileStatement"), "body" => .branch
  | some (str "ForStatement"), "body" => .branch
  | some (str "DoWhileStatement"), "body" => .branch
  | some (str "TryStatement"), "clauses" => .clauseArr
  | some (str "TryCatchClause"), "block" => .stmt
  | _, _ => .keep

/-- Synthetic block around single-statement bodies, keys in sorted order. -/
def wrap (w : Int) (src : J) (items : J) : J :=
  obj (fld "id" (num w 0) (fld "nodeType" (str "Block")
    (fld "src" src (fld "statements" (arr items) nil))))

def inj (after : List J) (w : Int) : J → Mode → J
  | cons x tl, .seq =>
    if isRet x then prepend after (cons x (inj after w tl .seq))
    else cons (inj after w x .stmt) (inj after w tl .seq)
  | cons x tl, .clauses => cons (inj after w x .clause) (inj after w tl .clauses)
  | arr xs, .seqArr => arr (inj after w xs .seq)
  | arr xs, .clauseArr => arr (inj after w xs .clauses)
  | obj fs, .stmt => obj (inj after w fs (.fields (get "nodeType" fs)))
  | obj fs, .clause => obj (inj after w fs (.fields (some (str "TryCatchClause"))))
  | obj fs, .branch =>
    let new := obj (inj after w fs (.fields (get "nodeType" fs)))
    if isBlock (obj fs) then new
    else
      let src := (get "src" fs).getD (str "0:0:0")
      if isRet (obj fs) then wrap w src (prepend after (cons (obj fs) nil))
      else wrap w src (cons new nil)
  | fld k v tl, .fields kind =>
    fld k (inj after w v (fieldMode kind k)) (inj after w tl (.fields kind))
  | x, _ => x

def appendL : J → List J → J
  | cons x tl, ys => cons x (appendL tl ys)
  | nil, ys => prepend ys nil
  | x, _ => x

/-- With no `after` hooks the original statements are left exactly as they are. -/
def rewrite (after : List J) (w : Int) (xs : J) : J :=
  if after = [] then xs else inj after w xs .seq

/-- The function body: `before`, then the rewritten statements, then `after`. -/
def edges (before after : List J) (w : Int) : J → J
  | fld k v tl =>
    if k = "statements" then
      match v with
      | arr xs => fld k (arr (prepend before (appendL (rewrite after w xs) after))) tl
      | _ => fld k v tl
    else fld k v (edges before after w tl)
  | x => x

def onBody (before after : List J) (w : Int) : J → J
  | fld k v tl =>
    if k = "body" then
      match v with
      | obj fs => fld k (obj (edges before after w fs)) tl
      | _ => fld k v tl
    else fld k v (onBody before after w tl)
  | x => x

/-- Instrument the function whose node id is `fid`; leave the rest alone. -/
def instrument (before after : List J) (w fid : Int) : J → J
  | obj fs =>
    if idOf (obj fs) = some fid then obj (onBody before after w fs)
    else obj (instrument before after w fid fs)
  | arr xs => arr (instrument before after w fid xs)
  | cons a b => cons (instrument before after w fid a) (instrument before after w fid b)
  | fld k a b => fld k (instrument before after w fid a) (instrument before after w fid b)
  | x => x

/-! ## Specification -/

/-- `Sub x y`: `x` occurs somewhere inside `y`. -/
inductive Sub : J → J → Prop
  | refl (x) : Sub x x
  | hd {x a b} : Sub x a → Sub x (cons a b)
  | tl {x a b} : Sub x b → Sub x (cons a b)
  | val {x k a b} : Sub x a → Sub x (fld k a b)
  | rest {x k a b} : Sub x b → Sub x (fld k a b)
  | arr {x a} : Sub x a → Sub x (arr a)
  | obj {x a} : Sub x a → Sub x (obj a)

/-- Every `return` at any depth has the complete `after` list directly before it. -/
structure Covered (after : List J) (body : J) : Prop where
  inList : ∀ xs, Sub (arr xs) body → ∀ pre r post, toL xs = pre ++ r :: post →
    isRet r = true → after.map (strip false) <:+ pre.map (strip false)
  notBare : after ≠ [] → ∀ k v tl, Sub (fld k v tl) body → isRet v = false

/-- `assignments` as solc defines it: the ids of the statement's own declarations. -/
def declIds : J → J
  | cons d tl =>
    cons (match idOf d with | some i => num i 0 | none => null) (declIds tl)
  | x => x

def refsHere (x : J) : Bool :=
  !isKind "VariableDeclarationStatement" x ||
    match attr "declarations" x with
    | some (arr ds) => attr "assignments" x == some (arr (declIds ds))
    | _ => false

structure Faithful (before after : List J) (fid : Int) (old new : J) : Prop where
  /-- Up to ids, the output is the reference instrumentation: nothing extra, nothing missing. -/
  exact : strip false new = strip false (instrument before after (maxId old + 1) fid old)
  /-- Deleting the added nodes gives back the original AST, ids and source spans included. -/
  erases : erase (maxId old) new = old
  unique : (allIds new).Nodup
  refs : ∀ x, Sub x new → refsHere x = true
  covered : ∀ f, Sub f new → idOf f = some fid → ∀ body, attr "body" f = some body →
    Covered after body

/-! ## Executable checks -/

def ascending : List Int → Bool
  | a :: b :: tl => decide (a < b) && ascending (b :: tl)
  | _ => true

def uniqueB (x : J) : Bool := ascending ((allIds x).mergeSort (fun a b => decide (a ≤ b)))

def everywhere (p : J → Bool) : J → Bool
  | obj fs => p (obj fs) && everywhere p fs
  | arr xs => p (arr xs) && everywhere p xs
  | cons a b => p (cons a b) && everywhere p a && everywhere p b
  | fld k a b => p (fld k a b) && everywhere p a && everywhere p b
  | x => p x

/-- `rev` is the reversed stripped `after` list; `prev` the reversed stripped left siblings. -/
def cov (rev : List J) : List J → J → Bool
  | prev, cons x tl =>
    (!isRet x || rev.isPrefixOf prev) && cov rev [] x && cov rev (strip false x :: prev) tl
  | _, fld _ v tl => (rev.isEmpty || !isRet v) && cov rev [] v && cov rev [] tl
  | _, arr xs => cov rev [] xs
  | _, obj fs => cov rev [] fs
  | _, _ => true

def covHere (after : List J) (fid : Int) (x : J) : Bool :=
  if idOf x = some fid then
    match attr "body" x with
    | some body => cov (after.map (strip false)).reverse [] body
    | none => true
  else true

structure Report where
  exact : Bool
  erases : Bool
  unique : Bool
  refs : Bool
  covered : Bool
  deriving Repr, DecidableEq

def report (before after : List J) (fid : Int) (old new : J) : Report where
  exact := strip false new = strip false (instrument before after (maxId old + 1) fid old)
  erases := erase (maxId old) new = old
  unique := uniqueB new
  refs := everywhere refsHere new
  covered := everywhere (covHere after fid) new

def Report.ok (r : Report) : Bool := r.exact && r.erases && r.unique && r.refs && r.covered

def check (before after : List J) (fid : Int) (old new : J) : Bool :=
  (report before after fid old new).ok

/-! ## Soundness of a passing check -/

theorem ascending_pairwise : ∀ {l : List Int}, ascending l = true → l.Pairwise (· < ·)
  | [], _ => .nil
  | [_], _ => List.pairwise_singleton _ _
  | a :: b :: tl, h => by
    simp only [ascending, Bool.and_eq_true, decide_eq_true_eq] at h
    have ih := ascending_pairwise h.2
    refine List.pairwise_cons.2 ⟨fun c hc => ?_, ih⟩
    rcases List.mem_cons.1 hc with rfl | hc
    · exact h.1
    · exact Int.lt_trans h.1 ((List.pairwise_cons.1 ih).1 c hc)

theorem uniqueB_sound {x : J} (h : uniqueB x = true) : (allIds x).Nodup := by
  have sorted := (ascending_pairwise h).imp (fun lt => Int.ne_of_lt lt)
  exact (List.mergeSort_perm _ _).nodup_iff.1 sorted

theorem everywhere_self {p : J → Bool} : ∀ y, everywhere p y = true → p y = true
  | obj _, h | arr _, h => by simp only [everywhere, Bool.and_eq_true] at h; exact h.1
  | cons _ _, h | fld _ _ _, h => by
    simp only [everywhere, Bool.and_eq_true] at h; exact h.1.1
  | J.null, h | J.bool _, h | J.num _ _, h | J.str _, h | J.nil, h => h

theorem everywhere_sound {p : J → Bool} {x y : J} (s : Sub x y) :
    everywhere p y = true → p x = true := by
  induction s with
  | refl => exact everywhere_self _
  | _ => simp_all [everywhere]

theorem cov_list (rev : List J) : ∀ xs prev, cov rev prev xs = true →
    ∀ pre r post, toL xs = pre ++ r :: post → isRet r = true →
      rev <+: (pre.map (strip false)).reverse ++ prev := by
  intro xs
  induction xs with
  | cons x tl _ ih =>
    intro prev h pre r post split ret
    simp only [cov, Bool.and_eq_true] at h
    cases pre with
    | nil =>
      simp only [toL, List.nil_append, List.cons.injEq] at split
      have hd := h.1.1
      rw [split.1, ret] at hd
      simpa using hd
    | cons p pre =>
      simp only [toL, List.cons_append, List.cons.injEq] at split
      have := ih _ h.2 pre r post split.2 ret
      simpa [split.1] using this
  | _ => intro prev _ pre r post split; simp [toL] at split

theorem cov_sub {rev : List J} {x y : J} (s : Sub x y) :
    ∀ prev, cov rev prev y = true → ∃ prev', cov rev prev' x = true := by
  induction s with
  | refl => exact fun prev h => ⟨prev, h⟩
  | hd _ ih => intro _ h; simp only [cov, Bool.and_eq_true] at h; exact ih _ h.1.2
  | tl _ ih => intro _ h; simp only [cov, Bool.and_eq_true] at h; exact ih _ h.2
  | val _ ih => intro _ h; simp only [cov, Bool.and_eq_true] at h; exact ih _ h.1.2
  | rest _ ih => intro _ h; simp only [cov, Bool.and_eq_true] at h; exact ih _ h.2
  | arr _ ih => intro _ h; exact ih [] (by simpa only [cov] using h)
  | obj _ ih => intro _ h; exact ih [] (by simpa only [cov] using h)

theorem cov_sound {after : List J} {body : J}
    (h : cov (after.map (strip false)).reverse [] body = true) : Covered after body where
  inList xs s pre r post split ret := by
    obtain ⟨_, hx⟩ := cov_sub s _ h
    have := cov_list _ xs [] (by simpa [cov] using hx) pre r post split ret
    exact List.reverse_prefix.1 (by simpa using this)
  notBare some k v tl s := by
    obtain ⟨_, hx⟩ := cov_sub s _ h
    simp only [cov, Bool.and_eq_true] at hx
    simpa [some] using hx.1.1

/-- A passing check on a concrete before/after pair establishes the whole specification. -/
theorem check_sound {before after : List J} {fid : Int} {old new : J}
    (h : check before after fid old new = true) : Faithful before after fid old new := by
  simp only [check, Report.ok, report, Bool.and_eq_true, decide_eq_true_eq] at h
  obtain ⟨⟨⟨⟨hexact, herase⟩, hunique⟩, hrefs⟩, hcov⟩ := h
  refine ⟨hexact, herase, uniqueB_sound hunique, fun x s => everywhere_sound s hrefs, ?_⟩
  intro f s hid body hbody
  have := everywhere_sound s hcov
  simp only [covHere, hid, hbody, ite_true] at this
  exact cov_sound this

/-! ## The model is conservative on every tree -/

/-- No node of `x` looks added. -/
def Old (hi : Int) (x : J) : Prop := ∀ i ∈ allIds x, i ≤ hi

theorem Old.notFresh {hi : Int} {x : J} (h : Old hi x) : fresh hi x = false := by
  cases x <;> simp only [fresh, idOf, attr]
  rename_i fs
  split
  · rename_i i hi'
    have : i ≤ hi := h i (by
      simp only [allIds, List.mem_append, Option.mem_toList]
      exact .inl (by simpa [idOf, attr] using hi'))
    simpa using this
  · rfl

@[simp] theorem fresh_arr (hi : Int) (x : J) : fresh hi (arr x) = false := rfl
@[simp] theorem fresh_cons (hi : Int) (x y : J) : fresh hi (cons x y) = false := rfl
@[simp] theorem fresh_fld (hi : Int) (k : String) (x y : J) : fresh hi (fld k x y) = false := rfl

theorem erase_old {hi : Int} : ∀ x, Old hi x → erase hi x = x := by
  intro x
  induction x with
  | cons a b iha ihb =>
    intro h
    have ha : Old hi a := fun i m => h i (by simp [allIds, m])
    have hb : Old hi b := fun i m => h i (by simp [allIds, m])
    simp [erase, ha.notFresh, iha ha, ihb hb]
  | fld k a b iha ihb =>
    intro h
    have ha : Old hi a := fun i m => h i (by simp [allIds, m])
    have hb : Old hi b := fun i m => h i (by simp [allIds, m])
    simp [erase, ha.notFresh, iha ha, ihb hb]
  | arr a ih => intro h; simp [erase, ih h]
  | obj a ih => intro h; simp [erase, ih (fun i m => h i (by simp [allIds, m]))]
  | _ => intro _; rfl

theorem erase_prepend {hi : Int} (tl : J) : ∀ l : List J, (∀ x ∈ l, fresh hi x = true) →
    erase hi (prepend l tl) = erase hi tl
  | [], _ => rfl
  | x :: xs, h => by
    simp [prepend, erase, h x (by simp), erase_prepend tl xs (fun y m => h y (by simp [m]))]

/-- Rewriting fields never touches `id`, so an old node still looks old. -/
theorem fresh_inj {hi : Int} {after : List J} {w : Int} {kind : Option J} : ∀ fs,
    fresh hi (obj (inj after w fs (.fields kind))) = fresh hi (obj fs) := by
  have key : ∀ fs, get "id" (inj after w fs (.fields kind)) = get "id" fs := by
    intro fs
    induction fs with
    | fld k v tl _ ih =>
      simp only [inj, get]
      split
      · subst k
        have : fieldMode kind "id" = .keep := by unfold fieldMode; split <;> simp_all
        rw [this]; cases v <;> simp [inj]
      · exact ih
    | _ => simp [inj]
  intro fs
  simp [fresh, idOf, attr, key fs]

theorem fresh_wrap {hi w : Int} (hw : hi < w) (src items : J) :
    fresh hi (wrap w src items) = true := by simp [fresh, idOf, attr, get, wrap, hw]

/-- `v'` is erased back to `v` when it sits in an object field. -/
def FieldBack (hi : Int) (v' v : J) : Prop :=
  (if fresh hi v' then unwrap (erase hi v') else erase hi v') = v

theorem erase_inj {hi w : Int} {after : List J} (hw : hi < w)
    (hooks : ∀ x ∈ after, fresh hi x = true) : ∀ x, Old hi x →
    (∀ m, m ≠ .branch → erase hi (inj after w x m) = x ∧ fresh hi (inj after w x m) = false) ∧
    FieldBack hi (inj after w x .branch) x := by
  intro x
  induction x with
  | cons a b iha ihb =>
    intro h
    have ha : Old hi a := fun i m => h i (by simp [allIds, m])
    have hb : Old hi b := fun i m => h i (by simp [allIds, m])
    have ea := (iha ha).1
    have eb := (ihb hb).1
    have same := erase_old _ h
    have nf := h.notFresh
    refine ⟨fun m _ => ?_, by simp [FieldBack, inj, same, nf]⟩
    cases m <;> try exact ⟨by simpa [inj] using same, by simp [inj]⟩
    · simp only [inj]
      split
      · refine ⟨?_, ?_⟩
        · rw [erase_prepend _ _ hooks]
          simp [erase, ha.notFresh, erase_old _ ha, (eb .seq (by simp)).1]
        · cases after <;> rfl
      · exact ⟨by simp [erase, (ea .stmt (by simp)).1, (ea .stmt (by simp)).2,
          (eb .seq (by simp)).1], rfl⟩
    · exact ⟨by simp [inj, erase, (ea .clause (by simp)).1, (ea .clause (by simp)).2,
        (eb .clauses (by simp)).1], rfl⟩
  | fld k a b iha ihb =>
    intro h
    have ha : Old hi a := fun i m => h i (by simp [allIds, m])
    have hb : Old hi b := fun i m => h i (by simp [allIds, m])
    have same := erase_old _ h
    have nf := h.notFresh
    refine ⟨fun m _ => ?_, by simp [FieldBack, inj, same, nf]⟩
    cases m <;> try exact ⟨by simpa [inj] using same, by simp [inj]⟩
    rename_i kind _
    refine ⟨?_, rfl⟩
    simp only [inj, erase, ((ihb hb).1 (.fields kind) (by simp)).1]
    congr 1
    by_cases hm : fieldMode kind k = .branch
    · rw [hm]; exact (iha ha).2
    · have := (iha ha).1 _ hm
      simp [this.1, this.2]
  | arr a ih =>
    intro h
    have same := erase_old _ h
    have nf := h.notFresh
    have e := (ih h).1
    refine ⟨fun m _ => ?_, by simp [FieldBack, inj, same, nf]⟩
    cases m <;> try exact ⟨by simpa [inj] using same, by simp [inj]⟩
    · exact ⟨by simp [inj, erase, (e .seq (by simp)).1], rfl⟩
    · exact ⟨by simp [inj, erase, (e .clauses (by simp)).1], rfl⟩
  | obj a ih =>
    intro h
    have same := erase_old _ h
    have nf := h.notFresh
    have e := (ih (fun i m => h i (by simp [allIds, m]))).1
    have field : ∀ kind, erase hi (obj (inj after w a (.fields kind))) = obj a ∧
        fresh hi (obj (inj after w a (.fields kind))) = false := fun kind =>
      ⟨by simp [erase, (e (.fields kind) (by simp)).1], by rw [fresh_inj, nf]⟩
    refine ⟨fun m _ => ?_, ?_⟩
    · cases m <;> try exact ⟨by simpa [inj] using same, by simpa [inj] using nf⟩
      · exact field _
      · exact absurd rfl ‹_›
      · exact field _
    · simp only [FieldBack, inj]
      split
      · simp [field]
      · split
        · rw [ite_eq_left (fresh_wrap hw _ _)]
          simp [wrap, erase, unwrap, attr, get, erase_prepend _ _ hooks, nf,
            erase_old _ (fun i m => h i (by simp [allIds, m]) : Old hi a)]
        · rw [ite_eq_left (fresh_wrap hw _ _)]
          have := field (get "nodeType" a)
          simp only [erase] at this
          simp [wrap, erase, unwrap, attr, get, this]
  | _ =>
    intro _
    exact ⟨fun m _ => by cases m <;> exact ⟨rfl, rfl⟩, rfl⟩

theorem erase_appendL {hi : Int} {ys : List J} (hooks : ∀ x ∈ ys, fresh hi x = true) :
    ∀ x, erase hi (appendL x ys) = erase hi x := by
  intro x
  induction x with
  | cons a b _ ih => simp [appendL, erase, ih]
  | nil => simp [appendL, erase_prepend _ _ hooks]
  | _ => rfl

theorem erase_edges {hi w : Int} {before after : List J} (hw : hi < w)
    (hb : ∀ x ∈ before, fresh hi x = true) (ha : ∀ x ∈ after, fresh hi x = true) :
    ∀ fs, Old hi fs → erase hi (edges before after w fs) = fs ∧
      get "id" (edges before after w fs) = get "id" fs := by
  intro fs
  induction fs with
  | fld k v tl ihv ih =>
    clear ihv
    intro h
    have hv : Old hi v := fun i m => h i (by simp [allIds, m])
    have ht : Old hi tl := fun i m => h i (by simp [allIds, m])
    have same := erase_old _ h
    simp only [edges]
    split
    · split
      · rename_i xs
        have : erase hi (rewrite after w xs) = xs := by
          unfold rewrite
          split
          · exact erase_old _ hv
          · exact ((erase_inj hw ha xs hv).1 .seq (by simp)).1
        simp_all [erase, erase_prepend _ _ hb, erase_appendL ha, erase_old _ ht, get]
      · exact ⟨same, rfl⟩
    · simp [erase, hv.notFresh, erase_old _ hv, ih ht, get]
  | _ => intro h; exact ⟨erase_old _ h, rfl⟩

theorem erase_onBody {hi w : Int} {before after : List J} (hw : hi < w)
    (hb : ∀ x ∈ before, fresh hi x = true) (ha : ∀ x ∈ after, fresh hi x = true) :
    ∀ fs, Old hi fs → erase hi (onBody before after w fs) = fs ∧
      get "id" (onBody before after w fs) = get "id" fs := by
  intro fs
  induction fs with
  | fld k v tl ihv ih =>
    clear ihv
    intro h
    have hv : Old hi v := fun i m => h i (by simp [allIds, m])
    have ht : Old hi tl := fun i m => h i (by simp [allIds, m])
    have same := erase_old _ h
    simp only [onBody]
    split
    · split
      · rename_i xs
        have e := erase_edges hw hb ha xs (fun i m => hv i (by simp [allIds, m]))
        have nf : fresh hi (obj (edges before after w xs)) = false := by
          have := hv.notFresh
          simpa only [fresh, idOf, attr, e.2] using this
        simp_all [erase, erase_old _ ht, get]
      · exact ⟨same, rfl⟩
    · simp [erase, hv.notFresh, erase_old _ hv, ih ht, get]
  | _ => intro h; exact ⟨erase_old _ h, rfl⟩

/-- For EVERY tree, removing what the reference instrumenter added restores the original. -/
theorem erase_instrument {hi w fid : Int} {before after : List J} (hw : hi < w)
    (hb : ∀ x ∈ before, fresh hi x = true) (ha : ∀ x ∈ after, fresh hi x = true) :
    ∀ x, Old hi x → erase hi (instrument before after w fid x) = x ∧
      fresh hi (instrument before after w fid x) = false ∧
      get "id" (instrument before after w fid x) =
        (get "id" x).map (instrument before after w fid) := by
  intro x
  induction x with
  | cons a b iha ihb =>
    intro h
    have ea := iha (fun i m => h i (by simp [allIds, m]))
    have eb := ihb (fun i m => h i (by simp [allIds, m]))
    simp [instrument, erase, ea, eb, get]
  | fld k a b iha ihb =>
    intro h
    have oa : Old hi a := fun i m => h i (by simp [allIds, m])
    have ea := iha oa
    have eb := ihb (fun i m => h i (by simp [allIds, m]))
    refine ⟨by simp [instrument, erase, ea, eb], by simp [instrument], ?_⟩
    simp only [instrument, get, eb.2.2]
    split <;> rfl
  | arr a ih => intro h; simp [instrument, erase, ih h, get]
  | obj a ih =>
    intro h
    have oa : Old hi a := fun i m => h i (by simp [allIds, m])
    have nf := h.notFresh
    simp only [instrument]
    split
    · have e := erase_onBody hw hb ha a oa
      exact ⟨by simp [erase, e], by simpa only [fresh, idOf, attr, e.2] using nf, rfl⟩
    · have e := ih oa
      refine ⟨by simp [erase, e], ?_, rfl⟩
      simp only [fresh, idOf, attr, e.2.2] at nf ⊢
      cases hg : get "id" a with
      | none => rfl
      | some v =>
        rw [hg] at nf
        have same :
            (match some (instrument before after w fid v) with
              | some (num m 0) => some m
              | _ => none : Option Int) =
            (match some v with
              | some (num m 0) => some m
              | _ => none) := by
          cases v with
          | obj g => by_cases c : idOf (obj g) = some fid <;> simp [instrument, c]
          | _ => rfl
        simp only [Option.map]
        rw [same]
        exact nf
  | _ => intro h; exact ⟨rfl, h.notFresh, rfl⟩

/-! ## Id allocation on whole trees

Upstream proves `assigned` distinct on indexes. This lifts it to the recursive walk shared by
`utils::walk_renumber` (`saved = 0`) and `stitcher::assign_ids_with_snapshot`. The model puts
`id` first in each object; key order is not observable in JSON. -/

def renum (g : Nat → Nat) (node : Bool) : J → Nat → J × Nat
  | fld k v tl, i =>
    if node && k == "id" then renum g node tl i
    else
      let a := renum g false v i
      let b := renum g node tl a.2
      (fld k a.1 b.1, b.2)
  | obj fs, i =>
    if (get "nodeType" fs).isSome then
      let r := renum g true fs (i + 1)
      (obj (fld "id" (num (g i) 0) r.1), r.2)
    else
      let r := renum g false fs i
      (obj r.1, r.2)
  | arr xs, i => let r := renum g false xs i; (arr r.1, r.2)
  | cons a b, i =>
    let x := renum g false a i
    let y := renum g false b x.2
    (cons x.1 y.1, y.2)
  | x, i => (x, i)

/-- Only objects with a `nodeType` carry an id, as in solc output. -/
def Tagged (x : J) : Prop :=
  ∀ fs, Sub (obj fs) x → get "nodeType" fs = none → get "id" fs = none

theorem renum_get (g : Nat → Nat) (k : String) : ∀ fs i,
    get k fs = none → get k (renum g false fs i).1 = none := by
  intro fs
  induction fs with
  | fld k' v tl _ ih =>
    intro i h
    simp only [get] at h
    split at h
    · cases h
    · simp_all [renum, get]
  | obj a _ => intro i _; simp only [renum]; split <;> rfl
  | _ => intro i _; rfl

theorem renum_ids (g : Nat → Nat) : ∀ x node i, Tagged x →
    ∃ n, (renum g node x i).2 = i + n ∧
      allIds (renum g node x i).1 = (List.range' i n).map (fun j => (g j : Int)) := by
  intro x
  induction x with
  | cons a b iha ihb =>
    intro node i t
    obtain ⟨n, e, l⟩ := iha false i (fun fs s => t fs (.hd s))
    obtain ⟨m, e', l'⟩ := ihb false (i + n) (fun fs s => t fs (.tl s))
    refine ⟨n + m, by simp [renum, e, e', Nat.add_assoc], ?_⟩
    simp [renum, allIds, e, l, l', ← List.range'_append_1]
  | fld k a b iha ihb =>
    intro node i t
    simp only [renum]
    split
    · exact ihb node i (fun fs s => t fs (.rest s))
    · obtain ⟨n, e, l⟩ := iha false i (fun fs s => t fs (.val s))
      obtain ⟨m, e', l'⟩ := ihb node (i + n) (fun fs s => t fs (.rest s))
      refine ⟨n + m, by simp [e, e', Nat.add_assoc], ?_⟩
      simp [allIds, e, l, l', ← List.range'_append_1]
  | arr a ih => intro node i t; exact ih false i (fun fs s => t fs (.arr s))
  | obj a ih =>
    intro node i t
    have ta : Tagged a := fun fs s => t fs (.obj s)
    simp only [renum]
    split
    · obtain ⟨n, e, l⟩ := ih true (i + 1) ta
      refine ⟨n + 1, by simp [e]; omega, ?_⟩
      simp [allIds, idOf, attr, get, l, List.range'_succ]
    · rename_i h
      obtain ⟨n, e, l⟩ := ih false i ta
      have none := renum_get g "id" a i (t a (.refl _) (by simpa using h))
      exact ⟨n, e, by simp [allIds, idOf, attr, none, l]⟩
  | _ => intro node i _; exact ⟨0, rfl, rfl⟩

/-- For EVERY tree, snapshot-then-fresh renumbering leaves all ids distinct. -/
theorem renum_unique {high saved : Nat} {snapshot : Nat → Nat} {x : J} (node : Bool) (i : Nat)
    (t : Tagged x) (bounded : ∀ k, k < saved → snapshot k ≤ high)
    (unique : ∀ a b, a < b → b < saved → snapshot a ≠ snapshot b) :
    (allIds (renum (fun j => assigned high saved j snapshot) node x i).1).Nodup := by
  obtain ⟨n, _, l⟩ := renum_ids (fun j => assigned high saved j snapshot) x node i t
  rw [l]
  refine List.pairwise_map.2 ((List.pairwise_lt_range' (s := i) (n := n)).imp ?_)
  intro a b lt eq
  exact distinct high saved a b snapshot bounded unique lt (Int.ofNat.inj eq)

end Receipt
