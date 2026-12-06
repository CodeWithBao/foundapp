package auth

import (
	"testing"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"unifind-dntu/internal/models"

	"golang.org/x/crypto/bcrypt"
)

func testAuthDB(t *testing.T) *gorm.DB {
	t.Helper()
	t.Setenv("JWT_SECRET", "test-only-auth-session-secret-more-than-32-bytes")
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
	if err := db.AutoMigrate(&models.User{}, &models.PasswordResetToken{}, &models.AuditLog{}); err != nil {
		t.Fatal(err)
	}
	return db
}

func newTestUserRepo(t *testing.T) UserRepository { return NewUserRepository(testAuthDB(t)) }

func TestAuthService_Register_Success(t *testing.T) {
	repo := newTestUserRepo(t)
	service := NewAuthService(repo)

	dto := RegisterDTO{
		Name:      "Nguyen Van A",
		Email:     "nva@dntu.edu.vn",
		Password:  "password123",
		StudentID: "DNTU-001",
	}

	res, err := service.Register(dto)
	if err != nil {
		t.Fatalf("Expected no error, got %v", err)
	}
	if res.User.Email != dto.Email {
		t.Errorf("Expected email %s, got %s", dto.Email, res.User.Email)
	}
	if res.Token == "" {
		t.Errorf("Expected non-empty JWT token")
	}
}

func TestAuthService_Register_DuplicateEmail(t *testing.T) {
	repo := newTestUserRepo(t)
	service := NewAuthService(repo)

	dto := RegisterDTO{
		Name:     "Test User",
		Email:    "dup@dntu.edu.vn",
		Password: "password123",
	}

	_, _ = service.Register(dto)
	_, err := service.Register(dto)
	if err == nil {
		t.Fatalf("Expected duplicate email error, got nil")
	}
}

func TestAuthService_Login_Success(t *testing.T) {
	repo := newTestUserRepo(t)
	service := NewAuthService(repo)

	hashedPassword, _ := bcrypt.GenerateFromPassword([]byte("secret123"), bcrypt.DefaultCost)
	repo.Create(&models.User{
		Name:         "User Active",
		Email:        "active@dntu.edu.vn",
		PasswordHash: string(hashedPassword),
		Role:         models.RoleUser,
		Status:       "ACTIVE",
	})

	res, err := service.Login(LoginDTO{
		Email:    "active@dntu.edu.vn",
		Password: "secret123",
	})
	if err != nil {
		t.Fatalf("Expected login success, got error %v", err)
	}
	if res.Token == "" {
		t.Errorf("Expected valid token")
	}
}

func TestAuthService_Login_InvalidPassword(t *testing.T) {
	repo := newTestUserRepo(t)
	service := NewAuthService(repo)

	hashedPassword, _ := bcrypt.GenerateFromPassword([]byte("secret123"), bcrypt.DefaultCost)
	repo.Create(&models.User{
		Name:         "User Active",
		Email:        "active@dntu.edu.vn",
		PasswordHash: string(hashedPassword),
		Role:         models.RoleUser,
		Status:       "ACTIVE",
	})

	_, err := service.Login(LoginDTO{
		Email:    "active@dntu.edu.vn",
		Password: "wrongpassword",
	})
	if err == nil {
		t.Fatalf("Expected error for wrong password, got nil")
	}
}

func TestAuthService_Login_UserNotFound(t *testing.T) {
	repo := newTestUserRepo(t)
	service := NewAuthService(repo)

	_, err := service.Login(LoginDTO{
		Email:    "notexist@dntu.edu.vn",
		Password: "password123",
	})
	if err == nil {
		t.Fatalf("Expected error for non-existent user, got nil")
	}
}

func TestAuthService_Login_BannedUser(t *testing.T) {
	repo := newTestUserRepo(t)
	service := NewAuthService(repo)

	hashedPassword, _ := bcrypt.GenerateFromPassword([]byte("secret123"), bcrypt.DefaultCost)
	repo.Create(&models.User{
		Name:         "User Banned",
		Email:        "banned@dntu.edu.vn",
		PasswordHash: string(hashedPassword),
		Role:         models.RoleUser,
		Status:       "BANNED",
	})

	_, err := service.Login(LoginDTO{
		Email:    "banned@dntu.edu.vn",
		Password: "secret123",
	})
	if err == nil {
		t.Fatalf("Expected banned account error, got nil")
	}
}
