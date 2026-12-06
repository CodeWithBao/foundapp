package user

import (
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"testing"
	"unifind-dntu/internal/models"
)

func profileDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&models.User{}); err != nil {
		t.Fatal(err)
	}
	return db
}
func TestProfileUpdateCannotRevertAdministratorFields(t *testing.T) {
	db := profileDB(t)
	repo := NewUserRepository(db)
	user := models.User{Name: "Original", Email: "profile@example.test", Role: models.RoleAdmin, Status: "ACTIVE", PasswordHash: "original-hash", SessionVersion: 4}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	stale, err := repo.FindByID(user.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&user).Updates(map[string]interface{}{"role": models.RoleUser, "password_hash": "new-hash", "avatar_url": "trusted-url"}).Error; err != nil {
		t.Fatal(err)
	}
	stale.Name = "New name"
	stale.Phone = "123"
	stale.StudentID = "ID42"
	stale.Avatar = "uploaded-id"
	if err := repo.Update(stale); err != nil {
		t.Fatal(err)
	}
	got, err := repo.FindByID(user.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.Name != "New name" || got.Role != models.RoleUser || got.Status != "ACTIVE" || got.PasswordHash != "new-hash" || got.SessionVersion != 4 || got.AvatarURL != "trusted-url" {
		t.Fatalf("unsafe profile write: %+v", got)
	}
	if stale.Role != models.RoleUser {
		t.Fatal("profile returned stale role")
	}
}
func TestProfileUpdateFailsAfterRevocationBanOrArchive(t *testing.T) {
	for _, state := range []string{"version", "ban", "archive"} {
		t.Run(state, func(t *testing.T) {
			db := profileDB(t)
			repo := NewUserRepository(db)
			user := models.User{Name: "Original", Email: "revoke@example.test", Role: models.RoleUser, Status: "ACTIVE"}
			if err := db.Create(&user).Error; err != nil {
				t.Fatal(err)
			}
			stale, err := repo.FindByID(user.ID)
			if err != nil {
				t.Fatal(err)
			}
			switch state {
			case "version":
				err = db.Model(&user).Update("session_version", 1).Error
			case "ban":
				err = db.Model(&user).Update("status", "BANNED").Error
			case "archive":
				err = db.Delete(&user).Error
			}
			if err != nil {
				t.Fatal(err)
			}
			stale.Name = "Forbidden change"
			stale.Status = "ACTIVE"
			stale.Role = models.RoleAdmin
			if err := repo.Update(stale); err == nil {
				t.Fatal("stale profile update accepted")
			}
			var got models.User
			if err := db.Unscoped().First(&got, user.ID).Error; err != nil {
				t.Fatal(err)
			}
			if got.Name != "Original" || got.Role != models.RoleUser {
				t.Fatalf("stale update mutated account: %+v", got)
			}
		})
	}
}
