package facade

import (
	"errors"
	"fmt"
	"sync"
	"testing"
	"unifind-dntu/internal/idempotency"
	"unifind-dntu/internal/models"
)

func TestClaimHandoverCommittedReplayAndConcurrency(t *testing.T) {
	db := setupTestDB()
	sqlDB, _ := db.DB()
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { sqlDB.Close() })
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	for i := 1; i <= 4; i++ {
		must(db.Create(&models.User{ID: uint(i), Email: fmt.Sprintf("%d@test", i), Name: "Fixture", Status: "ACTIVE", Role: models.RoleUser}).Error)
	}
	item := models.Item{UserID: 1, Title: "Fixture", Status: models.ItemStatusFound}
	must(db.Create(&item).Error)
	cf := NewClaimFacade(db, nil)
	first, err := cf.SubmitClaimWithKey(2, item.ID, "mine", "private", nil, "claim-1")
	must(err)
	replay, err := cf.SubmitClaimWithKey(2, item.ID, "mine", "private", nil, "claim-1")
	must(err)
	if replay.ID != first.ID {
		t.Fatal("claim replay created a new row")
	}
	if _, err := cf.SubmitClaimWithKey(2, item.ID, "changed", "private", nil, "claim-1"); !errors.Is(err, idempotency.ErrConflict) {
		t.Fatalf("claim payload conflict: %v", err)
	}
	other, err := cf.SubmitClaimWithKey(4, item.ID, "mine too", "private", nil, "claim-1")
	must(err)
	must(cf.ApproveClaim(first.ID, 3, "verified"))
	if err := cf.ApproveClaim(other.ID, 3, "another winner"); err == nil {
		t.Fatal("approved two claims for one item")
	}
	var wg sync.WaitGroup
	ids := make(chan uint, 10)
	errs := make(chan error, 10)
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			record, err := cf.HandoverWithKey(first.ID, 3, "Recipient", "Student", "Desk", "notes", "handover-1")
			if err != nil {
				errs <- err
			} else {
				ids <- record.ID
			}
		}()
	}
	wg.Wait()
	close(ids)
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	var recordID uint
	for id := range ids {
		if recordID != 0 && recordID != id {
			t.Fatal("handover replay created new row")
		}
		recordID = id
	}
	if _, err := cf.HandoverWithKey(first.ID, 3, "Recipient", "Student", "Desk", "changed", "handover-1"); !errors.Is(err, idempotency.ErrConflict) {
		t.Fatalf("handover payload conflict: %v", err)
	}
	if _, err := cf.Handover(first.ID, 3, "Recipient", "Student", "Desk", "notes"); err == nil {
		t.Fatal("legacy caller duplicated handover")
	}
	var count int64
	must(db.Model(&models.HandoverRecord{}).Count(&count).Error)
	if count != 1 {
		t.Fatalf("handover rows: %d", count)
	}
	must(db.Model(&models.AuditLog{}).Where("action = ?", "HANDOVER_COMPLETED").Count(&count).Error)
	if count != 1 {
		t.Fatalf("handover audit rows: %d", count)
	}
	// The invariant is mandatory even for two legacy writers without keys.
	secondItem := models.Item{UserID: 1, Title: "Legacy race", Status: models.ItemStatusFound}
	must(db.Create(&secondItem).Error)
	legacyClaim := models.Claim{ItemID: secondItem.ID, ClaimantID: 2, Status: models.ClaimStatusApproved}
	must(db.Create(&legacyClaim).Error)
	successes := make(chan bool, 2)
	for _, actor := range []uint{3, 4} {
		wg.Add(1)
		go func(actor uint) {
			defer wg.Done()
			_, err := cf.Handover(legacyClaim.ID, actor, "Recipient", "", "Desk", "")
			successes <- err == nil
		}(actor)
	}
	wg.Wait()
	close(successes)
	winners := 0
	for success := range successes {
		if success {
			winners++
		}
	}
	if winners != 1 {
		t.Fatalf("legacy handover race had %d winners", winners)
	}
	// Database constraints independently protect alternate writers, not just facade callers.
	if err := db.Create(&models.HandoverRecord{ClaimID: legacyClaim.ID, ItemID: secondItem.ID, StaffID: 3}).Error; err == nil {
		t.Fatal("database allowed duplicate handover")
	}
	if err := db.Model(&models.Claim{}).Where("id = ?", other.ID).Update("status", models.ClaimStatusApproved).Error; err == nil {
		t.Fatal("database allowed two winning claims")
	}
}
