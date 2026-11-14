package auth

import (
	"errors"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"time"
	"unifind-dntu/internal/models"
)

var (
	ErrSessionRevoked    = errors.New("invalid or revoked session")
	ErrUnavailable       = errors.New("authentication temporarily unavailable")
	ErrInvalidResetToken = errors.New("invalid or expired password reset token")
)

type UserRepository interface {
	Create(user *models.User) error
	FindByEmail(email string) (*models.User, error)
	FindByGoogleSub(googleSub string) (*models.User, error)
	FindByID(id uint) (*models.User, error)
	Update(user *models.User) error
	RecordLogin(user *models.User, now time.Time) (*models.User, error)
	ChangePassword(user *models.User, passwordHash string) error
	CreatePasswordReset(token *models.PasswordResetToken) error
	DeletePasswordReset(id uint) error
	ConsumePasswordReset(tokenHash, passwordHash string, now time.Time) error
}

type userRepository struct{ db *gorm.DB }

func NewUserRepository(db *gorm.DB) UserRepository       { return &userRepository{db: db} }
func (r *userRepository) Create(user *models.User) error { return r.db.Create(user).Error }
func (r *userRepository) FindByEmail(email string) (*models.User, error) {
	var user models.User
	if err := r.db.Where("email = ?", email).First(&user).Error; err != nil {
		return nil, err
	}
	return &user, nil
}
func (r *userRepository) FindByGoogleSub(sub string) (*models.User, error) {
	var user models.User
	if err := r.db.Where("google_sub = ?", sub).First(&user).Error; err != nil {
		return nil, err
	}
	return &user, nil
}
func (r *userRepository) FindByID(id uint) (*models.User, error) {
	var user models.User
	if err := r.db.First(&user, id).Error; err != nil {
		return nil, err
	}
	return &user, nil
}
func currentUser(db *gorm.DB, user *models.User) *gorm.DB {
	return db.Model(&models.User{}).Where("id = ? AND status = ? AND session_version = ?", user.ID, "ACTIVE", user.SessionVersion)
}
func checkedUpdate(result *gorm.DB) error {
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrSessionRevoked
	}
	return nil
}

// Update only the avatar fields used by Google sign-in, never an account snapshot.
func (r *userRepository) Update(user *models.User) error {
	return checkedUpdate(currentUser(r.db, user).Updates(map[string]interface{}{"avatar": user.Avatar, "avatar_url": user.AvatarURL}))
}
func (r *userRepository) RecordLogin(user *models.User, now time.Time) (*models.User, error) {
	result := currentUser(r.db, user).Where("COALESCE(password_hash, '') = ?", user.PasswordHash).
		Updates(map[string]interface{}{"last_login_at": now, "last_active_at": now, "tracking_started_at": gorm.Expr("COALESCE(tracking_started_at, ?)", now)})
	if err := checkedUpdate(result); err != nil {
		return nil, err
	}
	// A ban/password change racing the timestamp update must not mint its new version.
	fresh, err := r.FindByID(user.ID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrSessionRevoked
	}
	if err != nil {
		return nil, err
	}
	if fresh.Status != "ACTIVE" || fresh.SessionVersion != user.SessionVersion || fresh.PasswordHash != user.PasswordHash {
		return nil, ErrSessionRevoked
	}
	return fresh, nil
}
func (r *userRepository) ChangePassword(user *models.User, passwordHash string) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		if err := checkedUpdate(currentUser(tx, user).Where("password_hash = ? AND password_hash <> ''", user.PasswordHash).
			Updates(map[string]interface{}{"password_hash": passwordHash, "session_version": gorm.Expr("session_version + 1")})); err != nil {
			return err
		}
		return tx.Create(&models.AuditLog{UserID: user.ID, UserName: user.Name, Action: "CHANGE_PASSWORD", Entity: "USER", EntityID: user.ID, Description: "Local password changed; all prior sessions revoked"}).Error
	})
}
func (r *userRepository) CreatePasswordReset(token *models.PasswordResetToken) error {
	return r.db.Create(token).Error
}
func (r *userRepository) DeletePasswordReset(id uint) error {
	return r.db.Delete(&models.PasswordResetToken{}, id).Error
}
func (r *userRepository) ConsumePasswordReset(tokenHash, passwordHash string, now time.Time) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		var token models.PasswordResetToken
		err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("token_hash = ? AND consumed_at IS NULL AND expires_at > ?", tokenHash, now).First(&token).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ErrInvalidResetToken
		}
		if err != nil {
			return err
		}
		// Conditional consumption protects even databases without SELECT FOR UPDATE.
		result := tx.Model(&models.PasswordResetToken{}).Where("id = ? AND consumed_at IS NULL AND expires_at > ?", token.ID, now).Update("consumed_at", now)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return ErrInvalidResetToken
		}
		var user models.User
		err = tx.Where("id = ? AND status = ? AND session_version = ? AND password_hash <> '' AND auth_provider = ?", token.UserID, "ACTIVE", token.SessionVersion, "LOCAL").First(&user).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ErrInvalidResetToken
		}
		if err != nil {
			return err
		}
		result = currentUser(tx, &user).Where("password_hash = ? AND auth_provider = ?", user.PasswordHash, "LOCAL").
			Updates(map[string]interface{}{"password_hash": passwordHash, "session_version": gorm.Expr("session_version + 1")})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return ErrInvalidResetToken
		}
		return tx.Create(&models.AuditLog{UserID: user.ID, UserName: user.Name, Action: "PASSWORD_RESET", Entity: "USER", EntityID: user.ID, Description: "Local password reset completed; all prior sessions revoked"}).Error
	})
}
