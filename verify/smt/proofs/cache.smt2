(set-logic QF_BV)
; On a 64-bit target the guarded subtraction is safe and equivalent
; to comparing the exact (65-bit) sum, even at SIZE_MAX.
(declare-const request (_ BitVec 64))
(declare-const response (_ BitVec 64))
(declare-const budget (_ BitVec 64))
(define-fun admit () Bool (and (bvule request budget) (bvule response (bvsub budget request))))
(define-fun fits () Bool (bvule (bvadd ((_ zero_extend 1) request) ((_ zero_extend 1) response)) ((_ zero_extend 1) budget)))
(assert (distinct admit fits))
(check-sat)
