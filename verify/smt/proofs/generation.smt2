(set-logic QF_BV)
; A generation assigned before replacement can never authorize a hit
; after replacement. At saturation, no token is issued or accepted.
(declare-const old (_ BitVec 32))
(declare-const token (_ BitVec 32))
(define-fun limit () (_ BitVec 32) #xffffffff)
(define-fun next () (_ BitVec 32)
  (ite (= old limit) limit (bvadd old #x00000001)))
(define-fun accepts ((epoch (_ BitVec 32))) Bool
  (and (distinct epoch limit) (= token epoch)))
(assert (or (bvult next old) (and (accepts old) (accepts next))
            (and (= next limit) (accepts next))))
(check-sat)
