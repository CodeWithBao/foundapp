package facade

import (
	"errors"
	"fmt"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"unifind-dntu/internal/idempotency"
	"unifind-dntu/internal/models"
	"unifind-dntu/internal/patterns/observer"
)

func lockItem(tx *gorm.DB, id uint) (*models.Item, error) {
	var item models.Item
	err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&item, id).Error
	return &item, err
}
func (cf *ClaimFacade) SubmitClaim(actor, item uint, reason, secret string, evidence []string) (*models.Claim, error) {
	return cf.SubmitClaimWithKey(actor, item, reason, secret, evidence, "")
}
func (cf *ClaimFacade) SubmitClaimWithKey(actor, item uint, reason, secret string, evidence []string, key string) (*models.Claim, error) {
	if _, err := idempotency.Key("", key); err != nil {
		return nil, err
	}
	digest := idempotency.Digest(struct {
		Item           uint
		Reason, Secret string
		Evidence       []string
	}{item, reason, secret, evidence})
	var result *models.Claim
	var owner uint
	replay := false
	err := cf.db.Transaction(func(tx *gorm.DB) error {
		if key != "" {
			if err := idempotency.Actor(tx, actor); err != nil {
				return err
			}
			var old models.Claim
			err := tx.Unscoped().Preload("Evidences").Where("claimant_id = ? AND client_request_id = ?", actor, key).First(&old).Error
			if err == nil {
				if old.RequestDigest != digest {
					return idempotency.ErrConflict
				}
				result = &old
				replay = true
				return nil
			}
			if !errors.Is(err, gorm.ErrRecordNotFound) {
				return err
			}
		}
		locked, err := lockItem(tx, item)
		if err != nil {
			return err
		}
		owner = locked.UserID
		result, err = (&ClaimFacade{db: tx}).submitClaim(actor, item, reason, secret, evidence)
		if err != nil {
			return err
		}
		result.ClientRequestID = idempotency.Pointer(key)
		result.RequestDigest = digest
		return tx.Model(result).Updates(map[string]interface{}{"client_request_id": result.ClientRequestID, "request_digest": digest}).Error
	})
	if err != nil {
		return nil, err
	}
	if !replay && cf.notifier != nil {
		cf.notifier.Notify(observer.Event{Type: observer.EventClaimCreated, UserID: owner, Title: "Yêu cầu nhận đồ mới", Message: fmt.Sprintf("Yêu cầu nhận đồ #%d", result.ID), RelatedID: result.ID})
	}
	return result, nil
}

func (cf *ClaimFacade) ProcessClaimReview(id, actor uint, status models.ClaimStatus, note string) error {
	var claim models.Claim
	err := cf.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.First(&claim, id).Error; err != nil {
			return err
		}
		item, err := lockItem(tx, claim.ItemID)
		if err != nil {
			return err
		}
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&claim, id).Error; err != nil {
			return err
		}
		// An approved claim cannot be demoted and then bypass the one-winner rule.
		if claim.Status == models.ClaimStatusApproved || claim.Status == models.ClaimStatusReadyForHandover {
			if status != models.ClaimStatusReadyForHandover && status != models.ClaimStatusRejected {
				return idempotency.ErrConflict
			}
		}
		if status == models.ClaimStatusApproved {
			var count int64
			if err := tx.Model(&models.Claim{}).Where("item_id = ? AND id <> ? AND status IN ?", claim.ItemID, id, []models.ClaimStatus{models.ClaimStatusApproved, models.ClaimStatusReadyForHandover, models.ClaimStatusCompleted}).Count(&count).Error; err != nil {
				return err
			}
			if count > 0 || item.Status == models.ItemStatusReturned {
				return idempotency.ErrConflict
			}
		}
		return (&ClaimFacade{db: tx}).processClaimReview(id, actor, status, note)
	})
	if err == nil && cf.notifier != nil {
		cf.notifier.Notify(observer.Event{Type: observer.EventClaimUpdated, UserID: claim.ClaimantID, Title: "Trạng thái yêu cầu nhận đồ đã thay đổi", Message: string(status), RelatedID: claim.ID})
	}
	return err
}
func (cf *ClaimFacade) Handover(id, actor uint, name, student, location, notes string, images ...string) (*models.HandoverRecord, error) {
	return cf.HandoverWithKey(id, actor, name, student, location, notes, "", images...)
}
func (cf *ClaimFacade) HandoverWithKey(id, actor uint, name, student, location, notes, key string, images ...string) (*models.HandoverRecord, error) {
	if _, err := idempotency.Key("", key); err != nil {
		return nil, err
	}
	digest := idempotency.Digest(struct {
		Claim                          uint
		Name, Student, Location, Notes string
		Images                         []string
	}{id, name, student, location, notes, images})
	var result *models.HandoverRecord
	replay := false
	err := cf.db.Transaction(func(tx *gorm.DB) error {
		if key != "" {
			if err := idempotency.Actor(tx, actor); err != nil {
				return err
			}
			var old models.HandoverRecord
			err := tx.Where("staff_id = ? AND client_request_id = ?", actor, key).First(&old).Error
			if err == nil {
				if old.RequestDigest != digest {
					return idempotency.ErrConflict
				}
				result = &old
				replay = true
				return nil
			}
			if !errors.Is(err, gorm.ErrRecordNotFound) {
				return err
			}
		}
		var claim models.Claim
		if err := tx.First(&claim, id).Error; err != nil {
			return err
		}
		item, err := lockItem(tx, claim.ItemID)
		if err != nil {
			return err
		}
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&claim, id).Error; err != nil {
			return err
		}
		if item.Status == models.ItemStatusReturned {
			return errors.New("only approved claims can be handed over")
		}
		var count int64
		if err := tx.Model(&models.HandoverRecord{}).Where("claim_id = ? OR item_id = ?", id, claim.ItemID).Count(&count).Error; err != nil {
			return err
		}
		if count > 0 {
			return idempotency.ErrConflict
		}
		result, err = (&ClaimFacade{db: tx}).handover(id, actor, name, student, location, notes, images...)
		if err != nil {
			return err
		}
		result.ClientRequestID = idempotency.Pointer(key)
		result.RequestDigest = digest
		return tx.Model(result).Updates(map[string]interface{}{"client_request_id": result.ClientRequestID, "request_digest": digest}).Error
	})
	if err != nil {
		return nil, err
	}
	if !replay && cf.notifier != nil {
		cf.notifier.Notify(observer.Event{Type: observer.EventClaimUpdated, UserID: result.RecipientID, Title: "Bàn giao tài sản hoàn tất", Message: fmt.Sprintf("Vật phẩm #%d", result.ItemID), RelatedID: id})
	}
	return result, nil
}
