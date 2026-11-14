// Command rbac-fixtures creates opt-in accounts ONLY in a loopback test database.
package main

import (
	"log"
	"net/url"
	"os"
	"strings"
	"time"

	"unifind-dntu/internal/models"

	"golang.org/x/crypto/bcrypt"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

func main() {
	u, err := url.Parse(os.Getenv("DATABASE_URL"))
	if err != nil || u.Scheme != "postgres" || u.Hostname() != "127.0.0.1" || strings.TrimPrefix(u.Path, "/") != "rbac_test" {
		log.Fatal("Fixtures require the isolated loopback rbac_test database")
	}
	db, err := gorm.Open(postgres.Open(u.String()), &gorm.Config{})
	if err != nil {
		log.Fatal("Cannot connect to isolated database")
	}
	hash, err := bcrypt.GenerateFromPassword([]byte("Rbac-local-test!2026"), bcrypt.DefaultCost)
	if err != nil {
		log.Fatal(err)
	}
	now := time.Now().UTC()
	old := now.AddDate(0, 0, -100)
	for _, u := range []models.User{
		{Name: "RBAC Local Admin", Email: "rbac-admin@test.invalid", Role: models.RoleAdmin, TrackingStartedAt: &now},
		{Name: "RBAC Local Staff", Email: "rbac-staff@test.invalid", Role: models.RoleStaff, TrackingStartedAt: &now},
		{Name: "RBAC Local User", Email: "rbac-user@test.invalid", Role: models.RoleUser, TrackingStartedAt: &now},
		{Name: "RBAC Legacy Unknown", Email: "rbac-legacy@test.invalid", Role: models.RoleUser},
		{Name: "RBAC Never Logged In", Email: "rbac-never@test.invalid", Role: models.RoleUser, TrackingStartedAt: &now},
		{Name: "RBAC Inactive 100 Days", Email: "rbac-old@test.invalid", Role: models.RoleUser, TrackingStartedAt: &old, LastLoginAt: &old, LastActiveAt: &old},
	} {
		u.Status = "ACTIVE"
		u.AuthProvider = "LOCAL"
		u.PasswordHash = string(hash)
		if err := db.Where("email = ?", u.Email).FirstOrCreate(&u).Error; err != nil {
			log.Fatal("Fixture creation failed")
		}
	}
	log.Print("Isolated local test accounts created; no existing accounts changed")
}
