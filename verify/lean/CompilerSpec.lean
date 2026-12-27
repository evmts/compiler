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
