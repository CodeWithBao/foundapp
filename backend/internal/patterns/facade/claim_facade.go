package facade

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"unifind-dntu/internal/models"
	"unifind-dntu/internal/patterns/observer"

	"gorm.io/gorm"
)

type ClaimFacade struct {
	db       *gorm.DB
	notifier *observer.Subject
}

func NewClaimFacade(db *gorm.DB, notifier *observer.Subject) *ClaimFacade {
	return &ClaimFacade{
		db:       db,
		notifier: notifier,
	}
}

func (cf *ClaimFacade) submitClaim(claimantID uint, itemID uint, reason string, secretDetails string, evidences []string) (*models.Claim, error) {
	var item models.Item
	if err := cf.db.First(&item, itemID).Error; err != nil {
		return nil, errors.New("item not found")
	}

	// BR03: User cannot claim their own item
	if item.UserID == claimantID {
		return nil, errors.New("you cannot submit a claim for your own reported item")
	}

	// BR04: Item status check
	if item.IsLocked || item.Status == models.ItemStatusClosed || item.Status == models.ItemStatusReturned {
		return nil, errors.New("item is no longer available for claim")
	}

	// BR05: Duplicate claim check
	var existingCount int64
	if err := cf.db.Model(&models.Claim{}).
		Where("item_id = ? AND claimant_id = ? AND status NOT IN (?)", itemID, claimantID, []models.ClaimStatus{models.ClaimStatusRejected}).
		Count(&existingCount).Error; err != nil {
		return nil, err
	}
	if existingCount > 0 {
		return nil, errors.New("you already have an active claim for this item")
	}

	claim := models.Claim{
		ItemID:        itemID,
		ClaimantID:    claimantID,
		Reason:        reason,
		SecretDetails: secretDetails,
		Status:        models.ClaimStatusPending,
	}

	for _, imgURL := range evidences {
		claim.Evidences = append(claim.Evidences, models.ClaimEvidence{
			ImageURL: imgURL,
		})
	}

	if err := cf.db.Create(&claim).Error; err != nil {
		return nil, err
	}

	if cf.notifier != nil {
		cf.notifier.Notify(observer.Event{
			Type:      observer.EventClaimCreated,
			UserID:    item.UserID,
			Title:     "Yêu cầu nhận đồ mới",
			Message:   fmt.Sprintf("Có nhận yêu cầu mới cho vật phẩm #%d: %s", item.ID, item.Title),
			RelatedID: claim.ID,
		})
	}

	return &claim, nil
}

func (cf *ClaimFacade) ReviewClaim(claimID uint, staffID uint, note string) error {
	return cf.ProcessClaimReview(claimID, staffID, models.ClaimStatusUnderReview, note)
}

func (cf *ClaimFacade) ApproveClaim(claimID uint, staffID uint, note string) error {
	return cf.ProcessClaimReview(claimID, staffID, models.ClaimStatusApproved, note)
}

func (cf *ClaimFacade) RejectClaim(claimID uint, staffID uint, note string) error {
	return cf.ProcessClaimReview(claimID, staffID, models.ClaimStatusRejected, note)
}

func (cf *ClaimFacade) ReadyClaim(claimID uint, staffID uint, note string) error {
	return cf.ProcessClaimReview(claimID, staffID, models.ClaimStatusReadyForHandover, note)
}

func (cf *ClaimFacade) processClaimReview(claimID uint, staffID uint, newStatus models.ClaimStatus, note string) error {
	var claim models.Claim
	err := cf.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.First(&claim, claimID).Error; err != nil {
			return errors.New("claim not found")
		}
		if claim.Status == models.ClaimStatusCompleted || claim.Status == models.ClaimStatusRejected {
			return errors.New("claim is already finalized")
		}
		if newStatus == models.ClaimStatusReadyForHandover && claim.Status != models.ClaimStatusApproved {
			return errors.New("claim must be approved before handover preparation")
		}
		previousStatus := claim.Status
		claim.Status = newStatus
		claim.ReviewedBy = &staffID
		claim.ReviewNote = note
		result := tx.Model(&models.Claim{}).Where("id = ? AND status = ?", claim.ID, previousStatus).Updates(map[string]interface{}{"status": claim.Status, "reviewed_by": claim.ReviewedBy, "review_note": claim.ReviewNote})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return errors.New("claim state changed concurrently")
		}
		if newStatus == models.ClaimStatusApproved {
			if err := tx.Model(&models.Item{}).Where("id = ?", claim.ItemID).Update("is_locked", true).Error; err != nil {
				return err
			}
		}
		return tx.Create(&models.AuditLog{UserID: staffID, Action: "CLAIM_" + string(newStatus), Entity: "claim", EntityID: claim.ID, Description: "Claim review status changed"}).Error
	})
	if err != nil {
		return err
	}

	if cf.notifier != nil {
		cf.notifier.Notify(observer.Event{
			Type:      observer.EventClaimUpdated,
			UserID:    claim.ClaimantID,
			Title:     "Trạng thái yêu cầu nhận đồ đã thay đổi",
			Message:   fmt.Sprintf("Yêu cầu nhận đồ #%d của bạn đã được chuyển thành %s", claim.ID, newStatus),
			RelatedID: claim.ID,
		})
	}

	return nil
}

func (cf *ClaimFacade) handover(claimID uint, staffID uint, recipientName string, recipientStudentID string, location string, notes string, evidenceImages ...string) (*models.HandoverRecord, error) {
	var claim models.Claim
	if err := cf.db.Preload("Item").First(&claim, claimID).Error; err != nil {
		return nil, errors.New("claim not found")
	}

	if claim.Status != models.ClaimStatusApproved && claim.Status != models.ClaimStatusReadyForHandover {
		return nil, errors.New("only approved claims can be handed over")
	}
	var record models.HandoverRecord
	err := cf.db.Transaction(func(tx *gorm.DB) error {
		images := make([]string, 0, len(evidenceImages))
		seen := make(map[string]bool)
		for _, imageURL := range evidenceImages {
			const prefix = "/api/v1/uploads/"
			id := strings.TrimPrefix(imageURL, prefix)
			if !strings.HasPrefix(imageURL, prefix) || !regexp.MustCompile(`^[a-f0-9]{32}$`).MatchString(id) {
				return errors.New("handover evidence must be a private uploaded image")
			}
			var image models.UploadedImage
			if err := tx.Select("id", "user_id", "content_type").Where("id = ? AND user_id = ?", id, staffID).First(&image).Error; err != nil {
				return errors.New("handover evidence must belong to the current staff")
			}
			if image.ContentType != "image/jpeg" && image.ContentType != "image/png" && image.ContentType != "image/webp" {
				return errors.New("invalid handover evidence image type")
			}
			// Reject even hidden post attachments: they must never become public proof later.
			var attached int64
			if err := tx.Model(&models.ItemImage{}).Where("image_url = ?", imageURL).Count(&attached).Error; err != nil {
				return err
			}
			if attached > 0 {
				return errors.New("handover evidence must not be a post image")
			}
			if !seen[imageURL] {
				images = append(images, imageURL)
				seen[imageURL] = true
			}
		}
		previousStatus := claim.Status
		claim.Status = models.ClaimStatusCompleted
		claim.ReviewedBy = &staffID
		result := tx.Model(&models.Claim{}).Where("id = ? AND status = ?", claim.ID, previousStatus).Updates(map[string]interface{}{"status": claim.Status, "reviewed_by": claim.ReviewedBy})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return errors.New("claim state changed concurrently")
		}

		if err := tx.Model(&models.Item{}).Where("id = ?", claim.ItemID).Updates(map[string]interface{}{
			"status":    models.ItemStatusReturned,
			"is_locked": true,
		}).Error; err != nil {
			return err
		}

		name := recipientName
		if name == "" {
			var claimant models.User
			if err := tx.First(&claimant, claim.ClaimantID).Error; err == nil {
				name = claimant.Name
			}
		}

		studentID := recipientStudentID
		if studentID == "" {
			var claimant models.User
			if err := tx.First(&claimant, claim.ClaimantID).Error; err == nil {
				studentID = claimant.StudentID
			}
		}

		record = models.HandoverRecord{
			ClaimID:            claim.ID,
			ItemID:             claim.ItemID,
			RecipientID:        claim.ClaimantID,
			RecipientName:      name,
			RecipientStudentID: studentID,
			StaffID:            staffID,
			HandoverDate:       time.Now(),
			HandoverLocation:   location,
			Notes:              notes,
		}

		record.EvidenceImages = images
		if len(images) > 0 {
			record.EvidenceImage = images[0]
		}
		if err := tx.Create(&record).Error; err != nil {
			return err
		}

		return tx.Create(&models.AuditLog{UserID: staffID, Action: "HANDOVER_COMPLETED", Entity: "handover", EntityID: record.ID, Description: "Completed claim handover"}).Error
	})

	if err != nil {
		return nil, err
	}

	if cf.notifier != nil {
		cf.notifier.Notify(observer.Event{
			Type:      observer.EventClaimUpdated,
			UserID:    claim.ClaimantID,
			Title:     "Bàn giao tài sản hoàn tất",
			Message:   fmt.Sprintf("Vật phẩm #%d đã được bàn giao thành công!", claim.ItemID),
			RelatedID: claim.ID,
		})
	}

	return &record, nil
}
