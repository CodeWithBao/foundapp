package user

import (
	"unifind-dntu/internal/models"

	"gorm.io/gorm"
)

type UserRepository interface {
	FindAll() ([]models.User, error)
	FindByID(id uint) (*models.User, error)
	Update(user *models.User) error
}

type userRepository struct {
	db *gorm.DB
}

func NewUserRepository(db *gorm.DB) UserRepository {
	return &userRepository{db: db}
}

func (r *userRepository) FindAll() ([]models.User, error) {
	var users []models.User
	err := r.db.Omit("password_hash").Find(&users).Error
	return users, err
}

func (r *userRepository) FindByID(id uint) (*models.User, error) {
	var user models.User
	if err := r.db.First(&user, id).Error; err != nil {
		return nil, err
	}
	return &user, nil
}

// UpdateProfile never persists role/status/password/session fields from a stale snapshot.
func (r *userRepository) Update(user *models.User) error {
	result := r.db.Model(&models.User{}).
		Where("id = ? AND status = ? AND session_version = ?", user.ID, "ACTIVE", user.SessionVersion).
		Updates(map[string]interface{}{
			"name": user.Name, "phone": user.Phone, "student_id": user.StudentID, "avatar": user.Avatar,
		})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return gorm.ErrRecordNotFound
	}
	return r.db.First(user, user.ID).Error
}
