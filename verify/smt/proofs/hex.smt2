(set-logic QF_BV)
; An arbitrary byte survives lowercase ASCII hex emission and decoding.
(declare-const byte (_ BitVec 8))
(define-fun ascii ((digit (_ BitVec 8))) (_ BitVec 8)
  (bvadd digit (ite (bvult digit #x0a) #x30 #x57)))
(define-fun decode ((c (_ BitVec 8))) (_ BitVec 8)
  (bvsub c (ite (bvule c #x39) #x30 #x57)))
(define-fun hi () (_ BitVec 8) (ascii (bvlshr byte #x04)))
(define-fun lo () (_ BitVec 8) (ascii (bvand byte #x0f)))
(define-fun valid ((c (_ BitVec 8))) Bool
  (or (and (bvuge c #x30) (bvule c #x39)) (and (bvuge c #x61) (bvule c #x66))))
(assert (not (and (valid hi) (valid lo)
  (= (bvor (bvshl (decode hi) #x04) (decode lo)) byte))))
(check-sat)
