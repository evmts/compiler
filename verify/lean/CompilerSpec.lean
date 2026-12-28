import Std
set_option warningAsError true

def assigned (high saved index : Nat) (snapshot : Nat → Nat) :=
  if index < saved then snapshot index else high + (index - saved) + 1

theorem preserved (h s i : Nat) (f : Nat → Nat) (hi : i < s) :
    assigned h s i f = f i := by simp [assigned, hi]

theorem fresh (h s i : Nat) (f : Nat → Nat) (hi : s ≤ i) :
    h < assigned h s i f := by
  unfold assigned
  split <;> omega

theorem fresh_ordered (h s i j : Nat) (f : Nat → Nat)
    (hi : s ≤ i) (lt : i < j) : assigned h s i f < assigned h s j f := by
  unfold assigned
  split <;> split <;> omega

/-- After consuming n fresh IDs, a new replacement can start its own
    snapshot cursor at zero. Its fresh IDs follow all n earlier ones. -/
theorem staged_ordered (h s t n i j : Nat) (f g : Nat → Nat)
    (first_start : s ≤ i) (first_end : i < s + n) (second_start : t ≤ j) :
    assigned h s i f < assigned (h + n) t j g := by
  have later := fresh (h + n) t j g second_start
  apply Nat.lt_of_le_of_lt _ later
  simp only [assigned, ite_eq_right (Nat.not_lt.mpr first_start)]
  omega

/-- Resuming one allocation after saving its first n fresh IDs gives
    the same result at every index as allocating in one pass. -/
theorem assigned_resume (h s n i : Nat) (f : Nat → Nat) :
    assigned (h + n) (s + n) i (fun j => assigned h s j f) = assigned h s i f := by
  by_cases hi : i < s + n
  · exact preserved _ _ _ _ hi
  unfold assigned
  split <;> split <;> omega

theorem distinct (h s i j : Nat) (f : Nat → Nat)
    (bounded : ∀ k, k < s → f k ≤ h)
    (unique : ∀ a b, a < b → b < s → f a ≠ f b)
    (lt : i < j) : assigned h s i f ≠ assigned h s j f := by
  by_cases hj : j < s
  · rw [preserved h s i f (by omega), preserved h s j f hj]
    exact unique i j lt hj
  have upper := fresh h s j f (by omega)
  by_cases hi : i < s
  · rw [preserved h s i f hi]
    exact Nat.ne_of_lt (Nat.lt_of_le_of_lt (bounded i hi) upper)
  exact Nat.ne_of_lt (fresh_ordered h s i j f (Nat.le_of_not_lt hi) lt)

theorem hook_order (before body tail : List Nat) (i : Nat) (hi : i < body.length) :
    (before ++ body ++ tail)[before.length + i]? = body[i]? := by
  rw [List.getElem?_append_left (by simp; omega), List.getElem?_append_right (by omega)]
  simp

/- For one fixed executable, the serialized request is the key. Only
    hermetic jobs have a response that is a function of that key alone. -/
namespace Memo

variable {Key Response : Type} [DecidableEq Key]

def Valid (compile : Key → Response) (entry : Option (Key × Response)) : Prop :=
  ∀ k r, entry = some (k, r) → r = compile k

def lookup (entry : Option (Key × Response)) (eligible : Bool) (key : Key) : Option Response :=
  match entry with
  | none => none
  | some (k, r) => if eligible && k == key then some r else none

theorem hit_correct (compile : Key → Response) (entry : Option (Key × Response))
    (eligible : Bool) (key : Key) (response : Response)
    (valid : Valid compile entry) (hit : lookup entry eligible key = some response) :
    eligible = true ∧ response = compile key := by
  cases entry with
  | none => simp [lookup] at hit
  | some pair =>
    obtain ⟨k, r⟩ := pair
    have hr := valid k r rfl
    simp [lookup] at hit
    obtain ⟨⟨he, hk⟩, hv⟩ := hit
    exact ⟨he, by rw [← hv, hr, hk]⟩

def update (entry : Option (Key × Response)) (admit : Bool)
    (key : Key) (response : Response) :=
  if admit then some (key, response) else entry

omit [DecidableEq Key] in
theorem update_preserves (compile : Key → Response) (entry : Option (Key × Response))
    (admit : Bool) (key : Key) (response : Response)
    (valid : Valid compile entry) (correct : admit = true → response = compile key) :
    Valid compile (update entry admit key response) := by
  cases admit with
  | false => exact valid
  | true =>
    intro k r stored
    simp [update] at stored
    obtain ⟨rfl, rfl⟩ := stored
    exact correct rfl

theorem admission_bound (request response budget : Nat) :
    (request ≤ budget ∧ response ≤ budget - request) ↔ request + response ≤ budget := by
  omega

end Memo

/-- The two base-16 digits of a byte reconstruct that byte in order. -/
theorem byte_digits (byte : Nat) (bounded : byte < 256) :
    byte / 16 < 16 ∧ byte % 16 < 16 ∧ (byte / 16) * 16 + byte % 16 = byte := by
  omega

/-- Flatten a block to a sequence of normal statements and return exits.
    The inserted hooks are tagged none and the original statements some. -/
def edges : List Bool → List (Option Bool)
  | [] => []
  | false :: rest => some false :: edges rest
  | true :: rest => none :: some true :: edges rest

theorem original_order (body : List Bool) :
    (edges body).filterMap id = body := by
  induction body with
  | nil => rfl
  | cons b rest ih => cases b <;> simp [edges, ih]

theorem exact_exit_coverage (body : List Bool) :
    (edges body).count none = body.count true := by
  induction body with
  | nil => rfl
  | cons b rest ih => cases b <;> simp [edges, ih]

theorem edges_append (left right : List Bool) :
    edges (left ++ right) = edges left ++ edges right := by
  induction left with
  | nil => rfl
  | cons b rest ih => cases b <;> simp [edges, ih]

/-- Block boundaries, including empty blocks, do not affect the hook stream. -/
theorem edges_flatten (blocks : List (List Bool)) :
    (blocks.map edges).flatten = edges blocks.flatten := by
  induction blocks with
  | nil => rfl
  | cons block rest ih => simp only [List.map_cons, List.flatten_cons, edges_append, ih]

/-- Instrumenting blocks separately preserves statement order and inserts
    exactly one hook per return in the flattened statement model. -/
theorem instrumented_blocks_spec (blocks : List (List Bool)) :
    ((blocks.map edges).flatten.filterMap id = blocks.flatten) ∧
    (blocks.map edges).flatten.count none = blocks.flatten.count true := by
  rw [edges_flatten]
  exact ⟨original_order _, exact_exit_coverage _⟩

theorem immediately_before_return (front suffix : List Bool) :
    edges (front ++ true :: suffix) = edges front ++ none :: some true :: edges suffix := by
  rw [edges_append, edges]

/-- Early returns in the entry hook and original function both trigger exit hooks. -/
theorem entry_and_body_coverage (entry body : List Bool) :
    (edges (entry ++ body)).count none = entry.count true + body.count true := by
  rw [exact_exit_coverage, List.count_append]

theorem entry_return_precedes_body (front suffix body : List Bool) :
    edges ((front ++ true :: suffix) ++ body) =
      edges front ++ none :: some true :: edges (suffix ++ body) := by
  rw [List.append_assoc, List.cons_append, immediately_before_return]

/- Model response generations independently of serialized keys. An old
   token stays invalid across arbitrarily many intervening replacements. -/
namespace Generation

def step (limit g : Nat) := min limit (g + 1)
def accepts (limit g token : Nat) : Prop := g < limit ∧ token = g

theorem replacement_invalidates (limit g token : Nat) (live : accepts limit g token) :
    ¬ accepts limit (step limit g) token := by
  unfold accepts at *
  unfold step
  omega

theorem saturation_disables (limit token : Nat) :
    ¬ accepts limit (step limit limit) token := by
  unfold accepts step
  omega

def advance (limit current : Nat) : Nat → Nat
  | 0 => current
  | n+1 => step limit (advance limit current n)

theorem stale_never_revives (limit token current : Nat) (later : token < current)
    (bound : current ≤ limit) (steps : Nat) :
    ¬ accepts limit (advance limit current steps) token := by
  have monotone : ∀ n, current ≤ advance limit current n := by
    intro n
    induction n with
    | zero => exact Nat.le_refl _
    | succ n ih =>
      rw [advance]
      unfold step
      omega
  have := monotone steps
  unfold accepts
  omega

end Generation

namespace Publication

/-- Model a complete read as a sequence of chunks. Each read checks the
    next prefix and advances by exactly the number of bytes returned. -/
def matchesFile : List (List UInt8) → List UInt8 → Prop
  | [], bytes => bytes = []
  | chunk :: rest, bytes =>
    bytes.take chunk.length = chunk ∧ matchesFile rest (bytes.drop chunk.length)

theorem streaming_exact (chunks : List (List UInt8)) (bytes : List UInt8) :
    matchesFile chunks bytes ↔ bytes = chunks.flatten := by
  induction chunks generalizing bytes with
  | nil => simp [matchesFile]
  | cons chunk rest ih =>
    rw [matchesFile, ih, List.flatten_cons]
    constructor
    · rintro ⟨prefixEq, suffixEq⟩
      calc
        bytes = bytes.take chunk.length ++ bytes.drop chunk.length :=
          (List.take_append_drop chunk.length bytes).symm
        _ = chunk ++ rest.flatten := by rw [prefixEq, suffixEq]
    · intro h
      subst bytes
      simp

theorem independent_of_chunking (left right : List (List UInt8)) (bytes : List UInt8)
    (same : left.flatten = right.flatten) :
    matchesFile left bytes ↔ matchesFile right bytes := by
  rw [streaming_exact, streaming_exact, same]

end Publication

namespace LegacyImports

/-- Each discovered source body is read with a limit equal to the remaining
    byte budget. A read that exceeds the limit aborts compilation. -/
def admit : Nat → List Nat → Option Nat
  | budget, [] => some budget
  | budget, n :: ns => if n ≤ budget then admit (budget - n) ns else none

theorem exact_budget (sizes : List Nat) (budget remaining : Nat) :
    admit budget sizes = some remaining ↔ sizes.sum + remaining = budget := by
  induction sizes generalizing budget with
  | nil => simp [admit, eq_comm]
  | cons n ns ih =>
    rw [admit, List.sum_cons]
    split
    · rw [ih]
      omega
    · simp only [reduceCtorEq, false_iff]
      omega

theorem independent_of_discovery_order (sizes other : List Nat)
    (perm : sizes.Perm other) (budget remaining : Nat) :
    admit budget sizes = some remaining ↔ admit budget other = some remaining := by
  rw [exact_budget, exact_budget, perm.sum_nat]

end LegacyImports

namespace LinuxSpawn

/-- Three pipes, each with a read end (0) and write end (1). For every
    prefix of successful pipe creations the child-facing ends are closed
    in the parent. The other ends transfer only on a successful spawn. -/
def closes (opened pipe side : Nat) (success : Bool) :=
  if pipe < opened then
    (if side = (if pipe = 0 then 0 else 1) then 1 else 0) +
    (if !success && side == (if pipe = 0 then 1 else 0) then 1 else 0)
  else 0

theorem failure_closes_once (opened pipe side : Nat) (valid : side ≤ 1) :
    closes opened pipe side false = if pipe < opened then 1 else 0 := by
  have : side = 0 ∨ side = 1 := by omega
  rcases this with h | h <;> by_cases hp : pipe = 0 <;> simp [closes, h, hp]

theorem success_partitions_ownership (pipe side : Nat) (p : pipe < 3) (s : side ≤ 1) :
    closes 3 pipe side true + (if side = (if pipe = 0 then 1 else 0) then 1 else 0) = 1 := by
  simp only [closes, ite_eq_left p]
  have : side = 0 ∨ side = 1 := by omega
  rcases this with h | h <;> by_cases hp : pipe = 0 <;> simp [h, hp]

end LinuxSpawn

namespace DiskPublication

/-- Repeated hits on one live memo entry with a fixed disk path.
    None disables publication for the call. Some models the outcome of
    an atomic save if it is attempted. Count successful replacements. -/
def writes : Bool → List (Option Bool) → Nat
  | _, [] => 0
  | true, _ :: rest => writes true rest
  | false, some true :: rest => 1 + writes true rest
  | false, _ :: rest => writes false rest

theorem persisted_skips_writes (hits : List (Option Bool)) :
    writes true hits = 0 := by
  induction hits with
  | nil => rfl
  | cons h t ih => exact ih

theorem publishes_once (hits : List (Option Bool)) :
    writes false hits = if some true ∈ hits then 1 else 0 := by
  induction hits with
  | nil => simp [writes]
  | cons h t ih =>
    cases h with
    | none => simp [writes, ih]
    | some ok => cases ok <;> simp [writes, ih, persisted_skips_writes]

theorem retry_after_failure (prior later : List (Option Bool))
    (pending : some true ∉ prior) :
    writes false (prior ++ some false :: later) = writes false later := by
  simp [publishes_once, pending]

end DiskPublication

namespace BuildRecord

/- A model of replay for a successful compile. The graph contains the
   logical names reported by solc, including its transitive imports.
   The filesystem must remain stable for the duration of capture. -/
variable {Key Body Result : Type} [DecidableEq Key]

def resolve (supplied disk : Key → Option Body) (k : Key) : Option Body :=
  match supplied k with
  | some b => some b
  | none => disk k

def capture (supplied disk : Key → Option Body) (graph : List Key) (k : Key) : Option Body :=
  if k ∈ graph then resolve supplied disk k else supplied k

theorem preserves_supplied (supplied disk : Key → Option Body) (graph : List Key)
    (k : Key) (b : Body) (known : supplied k = some b) :
    capture supplied disk graph k = some b := by
  simp [capture, resolve, known]

theorem graph_order_irrelevant (supplied disk : Key → Option Body) (graph other : List Key)
    (same : ∀ k, k ∈ graph ↔ k ∈ other) :
    capture supplied disk graph = capture supplied disk other := by
  funext k
  simp only [capture, same k]

/-- Once each reported unit has a body, an arbitrary replacement import
    callback (including one that always fails) cannot affect the result.
    The locality assumption is about the backend, not proved about solc. -/
theorem independent_of_callback (supplied disk replacement : Key → Option Body)
    (graph : List Key) (compile : (Key → Option Body) → Result)
    (loaded : ∀ k ∈ graph, ∃ b, resolve supplied disk k = some b)
    (locality : ∀ inputs, (∀ k ∈ graph, inputs k = resolve supplied disk k) →
      compile inputs = compile (resolve supplied disk)) :
    compile (resolve (capture supplied disk graph) replacement) = compile (resolve supplied disk) := by
  apply locality
  intro k member
  obtain ⟨b, found⟩ := loaded k member
  have saved : capture supplied disk graph k = some b := by
    simp [capture, member, found]
  rw [found]
  simp [resolve, saved]

end BuildRecord

namespace RootRemapping

/- Fix one importer under the project root. Consider the global and root
   contexts which both match that importer. Prefixes are already relative,
   and position is the original order for last-rule tie breaking. -/
structure Rule where
  context : Nat
  name : List UInt8
  position : Nat

def covers (p s : List UInt8) := ∃ t, s = p ++ t

def preferred (a b : Rule) :=
  a.name.length > b.name.length ∨
  (a.name.length = b.name.length ∧ a.position > b.position)

def outranks (a b : Rule) :=
  a.context > b.context ∨ (a.context = b.context ∧ preferred a b)

def survives (rules : List Rule) (a : Rule) :=
  ∀ b ∈ rules, b.context > a.context → ¬ covers b.name a.name

theorem nested (a b s : List UInt8) (ab : covers a b) (bs : covers b s) :
    covers a s := by
  obtain ⟨x, rfl⟩ := ab
  obtain ⟨y, rfl⟩ := bs
  exact ⟨x ++ y, List.append_assoc _ _ _⟩

theorem winner_survives (rules : List Rule) (a : Rule) (s : List UInt8)
    (hit : covers a.name s)
    (winner : ∀ b ∈ rules, covers b.name s → ¬ outranks b a) :
    survives rules a := by
  intro b mem longer matched
  exact winner b mem (nested _ _ _ matched hit) (Or.inl longer)

-- Two prefixes of one import are comparable. A surviving candidate
-- cannot have the longer matched if it has a shorter context.
theorem priority_preserved (rules : List Rule) (a b : Rule) (s : List UInt8)
    (ma : a ∈ rules) (mb : b ∈ rules)
    (sa : survives rules a) (sb : survives rules b)
    (ha : covers a.name s) (hb : covers b.name s) :
    outranks a b ↔ preferred a b := by
  have shorter : ∀ p q : List UInt8, covers p s → covers q s →
      p.length ≤ q.length → covers p q := by
    intro p q hp hq le
    obtain ⟨x, hx⟩ := hp
    obtain ⟨y, hy⟩ := hq
    have e : p = q.take p.length := by
      calc
        p = (p ++ x).take p.length := by simp
        _ = (q ++ y).take p.length := by rw [← hx, hy]
        _ = q.take p.length := List.take_append_of_le_length le
    exact ⟨q.drop p.length, (List.take_append_drop p.length q).symm.trans
      (congrArg (· ++ q.drop p.length) e.symm)⟩
  unfold outranks preferred
  have first : a.context > b.context → a.name.length > b.name.length := by
    intro h
    exact Nat.lt_of_not_ge fun le => sb a ma h (shorter _ _ ha hb le)
  have second : b.context > a.context → b.name.length > a.name.length := by
    intro h
    exact Nat.lt_of_not_ge fun le => sa b mb h (shorter _ _ hb ha le)
  omega

end RootRemapping

namespace ImportAlias

open RootRemapping

-- Aliases follow the configured rules. The table contains one entry per
-- observed (importer, spelling) pair. solc compares context length, then
-- prefix length, then position in the remapping list.
structure Entry where
  importer : List UInt8
  spelling : List UInt8
  target : List UInt8
  position : Nat

def applicable (e input : Entry) :=
  covers e.importer input.importer ∧ covers e.spelling input.spelling

def asRule (e : Entry) : Rule :=
  ⟨e.importer.length, e.spelling, e.position⟩

theorem prefixBound (p s : List UInt8) (h : covers p s) :
    p.length ≤ s.length ∧ (p.length = s.length → p = s) := by
  obtain ⟨tail, rfl⟩ := h
  constructor
  · simp
  · intro length
    simp at length
    simp [length]

theorem configured_loses (alias configured : Entry)
    (hit : applicable configured alias)
    (later : configured.position < alias.position) :
    outranks (asRule alias) (asRule configured) := by
  have hc := (prefixBound _ _ hit.1).1
  have hp := (prefixBound _ _ hit.2).1
  simp only [outranks, preferred, asRule]
  omega

-- The exact alias for a known edge shields it from any shorter alias,
-- including aliases of other files whose names prefix this importer's.
theorem winner_target (alias candidate : Entry)
    (hit : applicable candidate alias)
    (unique : candidate.importer = alias.importer →
      candidate.spelling = alias.spelling → candidate.target = alias.target)
    (wins : ¬ outranks (asRule alias) (asRule candidate)) :
    candidate.target = alias.target := by
  obtain ⟨hc, ec⟩ := prefixBound _ _ hit.1
  obtain ⟨hp, ep⟩ := prefixBound _ _ hit.2
  simp only [outranks, preferred, asRule] at wins
  exact unique (ec (by omega)) (ep (by omega))

end ImportAlias

namespace NamedSelection

/- Model the worklist over a stable, complete parse graph. A vertex may
   be an explicit source or a callback, regardless of its position on a
   path. The final inventory projection alone distinguishes them. -/
variable {Key : Type} (imports : Key → List Key) (root : Key)

inductive Reach : Key → Prop where
  | start : Reach root
  | step {source target : Key} : Reach source → target ∈ imports source → Reach target

def Sound (keys : List Key) := ∀ k ∈ keys, Reach imports root k

theorem expansion_sound (source : Key) (pending : List Key)
    (ok : Sound imports root (source :: pending)) :
    Sound imports root (imports source ++ pending) := by
  intro k hk
  rcases List.mem_append.mp hk with child | old
  · exact .step (ok source (by simp)) child
  · exact ok k (List.mem_cons_of_mem _ old)

-- At worklist exhaustion every child of every visited key was visited.
-- Reachability does not require the intermediate vertices to be inputs.
theorem exhaustion_complete (seen : List Key) (initial : root ∈ seen)
    (closed : ∀ s ∈ seen, ∀ t ∈ imports s, t ∈ seen)
    (key : Key) (path : Reach imports root key) : key ∈ seen := by
  induction path with
  | start => exact initial
  | step _ edge ih => exact closed _ ih _ edge

theorem selected_exactly [DecidableEq Key] (seen inputs : List Key)
    (sound : Sound imports root seen) (initial : root ∈ seen)
    (closed : ∀ s ∈ seen, ∀ t ∈ imports s, t ∈ seen) (key : Key) :
    key ∈ inputs.filter (fun k => decide (k ∈ seen)) ↔ key ∈ inputs ∧ Reach imports root key := by
  simp only [List.mem_filter, decide_eq_true_eq]
  exact and_congr_right fun _ => ⟨sound key, exhaustion_complete imports root seen initial closed key⟩

end NamedSelection
