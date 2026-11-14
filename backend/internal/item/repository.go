package item

import (
	"errors"
	"unifind-dntu/internal/models"

	"gorm.io/gorm"
)

type ItemRepository interface {
	Create(item *models.Item) error
	FindByID(id uint) (*models.Item, error)
	FindByUserAndClientRequestID(userID uint, clientRequestID string) (*models.Item, error)
	FindAll(filter ItemFilterDTO) ([]models.Item, int64, error)
	FindByUserID(userID uint) ([]models.Item, error)
	Update(item *models.Item, actorID uint, auditInventory bool) error
	Delete(id uint) error
	BusinessState(id uint) (activeClaims bool, hasRecords bool, err error)
	IncrementViews(id uint) error
	FindOppositeTypeItems(itemType models.ItemType) ([]models.Item, error)
	SaveMatch(match *models.Match) (bool, error)
}

type itemRepository struct{ db *gorm.DB }

func NewItemRepository(db *gorm.DB) ItemRepository       { return &itemRepository{db: db} }
func (r *itemRepository) Create(item *models.Item) error { return r.db.Create(item).Error }

func preloadItem(query *gorm.DB) *gorm.DB {
	return query.Preload("Category").Preload("Location").Preload("User").Preload("Images", func(db *gorm.DB) *gorm.DB {
		return db.Order("sort_order ASC, id ASC")
	})
}

func (r *itemRepository) FindByID(id uint) (*models.Item, error) {
	var item models.Item
	if err := preloadItem(r.db).First(&item, id).Error; err != nil {
		return nil, err
	}
	return &item, nil
}

func (r *itemRepository) FindByUserAndClientRequestID(userID uint, clientRequestID string) (*models.Item, error) {
	var item models.Item
	if err := preloadItem(r.db).Where("user_id = ? AND client_request_id = ?", userID, clientRequestID).First(&item).Error; err != nil {
		return nil, err
	}
	return &item, nil
}

func (r *itemRepository) FindAll(filter ItemFilterDTO) ([]models.Item, int64, error) {
	var items []models.Item
	var total int64
	query := preloadItem(r.db.Model(&models.Item{}).Where("items.is_hidden = ?", false))
	if filter.Status != "" {
		query = query.Where("items.status = ?", filter.Status)
	}
	if filter.Type != "" {
		query = query.Where("items.type = ?", filter.Type)
	}
	if filter.CategoryID > 0 {
		query = query.Where("items.category_id = ?", filter.CategoryID)
	}
	if filter.LocationID > 0 {
		query = query.Where("items.location_id = ?", filter.LocationID)
	}
	if filter.Category != "" {
		query = query.Joins("JOIN categories ON categories.id = items.category_id").Where("categories.name = ?", filter.Category)
	}
	if filter.Location != "" {
		query = query.Joins("JOIN locations ON locations.id = items.location_id").Where("locations.name = ?", filter.Location)
	}
	if filter.UserID > 0 {
		query = query.Where("items.user_id = ?", filter.UserID)
	}
	if filter.Search != "" {
		term := "%" + filter.Search + "%"
		query = query.Where("items.title LIKE ? OR items.description LIKE ? OR items.brand LIKE ? OR items.color LIKE ? OR items.distinct_features LIKE ?", term, term, term, term, term)
	}
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	page, limit := filter.Page, filter.Limit
	if page <= 0 {
		page = 1
	}
	if limit <= 0 {
		limit = 20
	}
	err := query.Order("items.created_at desc").Offset((page - 1) * limit).Limit(limit).Find(&items).Error
	return items, total, err
}

func (r *itemRepository) FindByUserID(userID uint) ([]models.Item, error) {
	var items []models.Item
	err := preloadItem(r.db).Where("user_id = ?", userID).Order("created_at desc").Find(&items).Error
	return items, err
}

func (r *itemRepository) Update(item *models.Item, actorID uint, auditInventory bool) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		// Do not overwrite a concurrent approval/lock or completed handover.
		result := tx.Model(&models.Item{}).Where("id = ? AND updated_at = ?", item.ID, item.UpdatedAt).
			Select("Title", "CategoryID", "LocationID", "Date", "Time", "Description", "Color", "Brand", "DistinctFeatures", "ImageFingerprint", "CurrentStorageLocation", "CustodyStatus", "Status", "UpdatedAt").Updates(item)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return ErrItemConflict
		}
		if auditInventory {
			if err := tx.Create(&models.AuditLog{UserID: actorID, Action: "INVENTORY_UPDATE", Entity: "item", EntityID: item.ID, Description: "Updated inventory status or custody"}).Error; err != nil {
				return err
			}
		}
		if len(item.Images) == 0 {
			return nil
		}
		if err := tx.Where("item_id = ?", item.ID).Delete(&models.ItemImage{}).Error; err != nil {
			return err
		}
		for i := range item.Images {
			item.Images[i].ItemID = item.ID
		}
		return tx.Create(&item.Images).Error
	})
}

func (r *itemRepository) BusinessState(id uint) (activeClaims bool, hasRecords bool, err error) {
	var count int64
	if r.db.Migrator().HasTable(&models.Claim{}) {
		err = r.db.Model(&models.Claim{}).Where("item_id = ?", id).Count(&count).Error
		if err != nil {
			return
		}
		hasRecords = count > 0
		err = r.db.Model(&models.Claim{}).Where("item_id = ? AND status <> ?", id, models.ClaimStatusRejected).Count(&count).Error
		if err != nil {
			return
		}
		activeClaims = count > 0
	}
	if r.db.Migrator().HasTable(&models.HandoverRecord{}) {
		err = r.db.Model(&models.HandoverRecord{}).Where("item_id = ?", id).Count(&count).Error
		hasRecords = hasRecords || count > 0
	}
	return
}

func (r *itemRepository) Delete(id uint) error { return r.db.Delete(&models.Item{}, id).Error }
func (r *itemRepository) IncrementViews(id uint) error {
	return r.db.Model(&models.Item{}).Where("id = ?", id).UpdateColumn("views", gorm.Expr("views + ?", 1)).Error
}

func (r *itemRepository) FindOppositeTypeItems(itemType models.ItemType) ([]models.Item, error) {
	targetType, targetStatus := models.ItemTypeLost, models.ItemStatusLost
	if itemType == models.ItemTypeLost {
		targetType, targetStatus = models.ItemTypeFound, models.ItemStatusFound
	}
	var items []models.Item
	err := preloadItem(r.db).Where("type = ? AND status = ? AND is_locked = ? AND is_hidden = ?", targetType, targetStatus, false, false).Find(&items).Error
	return items, err
}

func (r *itemRepository) SaveMatch(match *models.Match) (bool, error) {
	var existing models.Match
	err := r.db.Where("lost_item_id = ? AND found_item_id = ?", match.LostItemID, match.FoundItemID).First(&existing).Error
	if err == nil {
		return false, r.db.Model(&existing).Updates(map[string]interface{}{"score": match.Score, "matched_at": match.MatchedAt}).Error
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return false, err
	}
	if err := r.db.Create(match).Error; err != nil {
		return false, err
	}
	return true, nil
}
