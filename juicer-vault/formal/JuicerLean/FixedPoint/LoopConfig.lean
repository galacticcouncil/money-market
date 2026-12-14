import JuicerLean.FixedPoint.PublicCalls

namespace Juicer.LoopConfig

structure Stored where
  target : Nat := 0
  relever : Nat := 0
  delever : Nat := 0

-- SubLoop's per-vault rebalance bands and its admission bound, over vault ids
structure Registry where
  vaults : List Nat := []
  bands : Nat → Stored := fun _ => {}
  admission : Nat := 50

def bandAccepted (target relever delever : Nat) : Prop :=
  (target = 0 ∧ relever = 0 ∧ delever = 0) ∨
    (relever ≠ 0 ∧ delever ≠ 0 ∧ target ≤ 5000 ∧ relever ≤ 5000 ∧ delever ≤ 2500)

instance (target relever delever : Nat) : Decidable (bandAccepted target relever delever) := by
  unfold bandAccepted
  infer_instance

def bandOf (r : Registry) (v : Nat) : Nat × Nat × Nat :=
  let b := r.bands v
  if b.relever = 0 then (0, 500, 300) else (b.target, b.relever, b.delever)

def setBand (r : Registry) (v target relever delever : Nat) : Option Registry :=
  if v ∈ r.vaults ∧ bandAccepted target relever delever then
    some { r with bands := Function.update r.bands v ⟨target, relever, delever⟩ }
  else none

def setAdmission (r : Registry) (bps : Nat) : Option Registry :=
  if bps ≤ 10000 then some { r with admission := bps } else none

def Valid (r : Registry) : Prop :=
  (∀ v, bandAccepted (r.bands v).target (r.bands v).relever (r.bands v).delever) ∧ r.admission ≤ 10000

theorem initial_valid (vaults : List Nat) : Valid { vaults } := by
  exact ⟨fun _ => .inl ⟨rfl, rfl, rfl⟩, (by decide : (50 : Nat) ≤ 10000)⟩

theorem setBand_valid {r r' : Registry} {v target relever delever : Nat} (h : Valid r)
    (hs : setBand r v target relever delever = some r') : Valid r' := by
  unfold setBand at hs
  split at hs
  · next hok =>
    cases hs
    refine ⟨fun w => ?_, h.2⟩
    by_cases hw : w = v
    · subst hw
      simpa [Function.update_self] using hok.2
    · simpa [Function.update_of_ne hw] using h.1 w
  · cases hs

theorem setAdmission_valid {r r' : Registry} {bps : Nat} (h : Valid r)
    (hs : setAdmission r bps = some r') : Valid r' := by
  unfold setAdmission at hs
  split at hs
  · next hb => cases hs; exact ⟨h.1, hb⟩
  · cases hs

theorem setBand_unregistered (r : Registry) (v target relever delever : Nat) (hv : v ∉ r.vaults) :
    setBand r v target relever delever = none := by
  simp [setBand, hv]

theorem setBand_isolated {r r' : Registry} {v target relever delever : Nat}
    (hs : setBand r v target relever delever = some r') (w : Nat) (hw : w ≠ v) :
    bandOf r' w = bandOf r w := by
  unfold setBand at hs
  split at hs
  · cases hs
    simp [bandOf, Function.update_of_ne hw]
  · cases hs

theorem setBand_reads {r r' : Registry} {v target relever delever : Nat}
    (hs : setBand r v target relever delever = some r') :
    bandOf r' v = if relever = 0 then (0, 500, 300) else (target, relever, delever) := by
  unfold setBand at hs
  split at hs
  · cases hs
    simp [bandOf, Function.update_self]
  · cases hs

theorem bandOf_valid (r : Registry) (h : Valid r) (v : Nat) :
    (bandOf r v).2.1 ≠ 0 ∧ (bandOf r v).2.2 ≠ 0 ∧ (bandOf r v).1 ≤ 5000 ∧
      (bandOf r v).2.1 ≤ 5000 ∧ (bandOf r v).2.2 ≤ 2500 := by
  unfold bandOf
  dsimp only
  have hv := h.1 v
  split
  · decide
  · next hr =>
    rcases hv with ⟨_, h0, _⟩ | hv
    · exact absurd h0 hr
    · exact hv

-- what the vault model reads: every view of a valid registry is a model band
def modelBand (r : Registry) (h : Valid r) (v : Nat) : PublicCalls.Band :=
  ⟨(bandOf r v).1, (bandOf r v).2.1, (bandOf r v).2.2, bandOf_valid r h v⟩

theorem modelBand_view (r : Registry) (h : Valid r) (v : Nat) :
    ((modelBand r h v).gap, (modelBand r h v).relever, (modelBand r h v).delever) = bandOf r v := rfl

-- CompoundLogic._headroomOpen: the cap is the band's delever point less the exit gap; the
-- reserve's liquidation threshold takes no part, in the cap or in the band setter
def exitCap (maxLtv : Nat) (band : Nat × Nat × Nat) (enabled : Bool) (gap : Nat) : Option Nat :=
  let point := maxLtv - band.1 + band.2.2
  if !enabled || point ≤ gap then none else some (point - gap)

-- the vault's debt against the collateral left in Aave after this exit and the releases still owed
def headroomFits (cap debt8 value8 supplied leaving : Nat) : Bool :=
  leaving < supplied && 0 < value8 && debt8 * 10000 ≤ value8 * (supplied - leaving) / supplied * cap

theorem exitCap_le_point {maxLtv cap gap : Nat} {band : Nat × Nat × Nat} {enabled : Bool}
    (h : exitCap maxLtv band enabled gap = some cap) : cap ≤ maxLtv - band.1 + band.2.2 := by
  unfold exitCap at h
  dsimp only at h
  split at h
  · cases h
  · cases h
    omega

theorem exitCap_le_valid {r : Registry} (hr : Valid r) {v maxLtv cap gap : Nat} {enabled : Bool}
    (h : exitCap maxLtv (bandOf r v) enabled gap = some cap) : cap ≤ maxLtv + 2500 := by
  have := exitCap_le_point h
  have := (bandOf_valid r hr v).2.2.2.2
  omega

-- the launch band 200/300/1200 under an 80% max LTV with a 200 bps gap caps exits at 88%, over an 85%
-- liquidation threshold; the earlier 500/1000/800 band at 83%, was 80%; a 78/90 band without a gap at 90%
theorem exitCap_examples :
    exitCap 8000 (200, 300, 1200) true 200 = some 8800 ∧
    exitCap 8000 (500, 1000, 800) true 0 = some 8300 ∧ exitCap 8000 (200, 1000, 1200) true 0 = some 9000 ∧
      exitCap 8000 (0, 500, 300) true 0 = some 8300 ∧ exitCap 8000 (500, 1000, 800) false 0 = none ∧
      exitCap 8000 (500, 1000, 800) true 8300 = none := by
  decide

-- the debt the next rebalance reads against the collateral it reads, when that is no more debt and
-- at least the gate's collateral estimate, stays at or under the cap
theorem headroomFits_ltv {cap debt8 value8 supplied leaving debt8' value8' : Nat}
    (h : headroomFits cap debt8 value8 supplied leaving = true)
    (hv : value8 * (supplied - leaving) / supplied ≤ value8') (hd : debt8' ≤ debt8) :
    debt8' * 10000 / value8' ≤ cap := by
  simp only [headroomFits, Bool.and_eq_true, decide_eq_true_eq] at h
  apply Nat.div_le_of_le_mul
  calc debt8' * 10000 ≤ debt8 * 10000 := Nat.mul_le_mul_right _ hd
    _ ≤ value8 * (supplied - leaving) / supplied * cap := h.2
    _ ≤ value8' * cap := Nat.mul_le_mul_right _ hv

end Juicer.LoopConfig
