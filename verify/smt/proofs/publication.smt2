(set-logic QF_AUFLIA)
; Abstract file contents by equality, reserving one value for absence.
; Model successful atomic replacement under a single writer. Both calls
; use the same compilation. Only the requested subset can change.
(declare-const fs (Array Int Int))
(declare-const missing Int)
(declare-const key Int)
(declare-const other Int)
(declare-const desired Int)
(declare-const selected Bool)
(declare-const disabled Bool)
(declare-const failed Bool)
(assert (distinct desired missing))
(assert (distinct key other))
(define-fun requested () Bool (and selected (not disabled) (not failed)))
(define-fun write () Bool (and requested (distinct (select fs key) desired)))
(define-fun first () (Array Int Int) (ite write (store fs key desired) fs))
; A subsequent successful whole-project request hits the compiler cache.
(define-fun repair () Bool (distinct (select first key) desired))
(define-fun second () (Array Int Int) (ite repair (store first key desired) first))
(assert (or
  (and (not requested) (distinct first fs))
  (and requested (distinct (select first key) desired))
  (and requested repair)
  (and (= (select fs key) desired) write)
  (distinct (select second key) desired)
  (distinct (select second other) (select fs other))))
(check-sat)
