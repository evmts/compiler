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
