// Package idempotency supplies explicit domain helpers, not retry middleware.
package idempotency

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"regexp"
	"unifind-dntu/internal/models"
)

var ErrConflict = errors.New("idempotency key was already used with a different payload")
var ErrInvalid = errors.New("invalid idempotency key (use 1-64 safe ASCII characters)")
var safe = regexp.MustCompile(`^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,63}$`)

func Key(header, body string) (string, error) {
	if header != "" && body != "" && header != body {
		return "", ErrInvalid
	}
	if header != "" {
		body = header
	}
	if body != "" && !safe.MatchString(body) {
		return "", ErrInvalid
	}
	return body, nil
}
func Pointer(key string) *string {
	if key == "" {
		return nil
	}
	return &key
}
func Digest(value interface{}) string {
	data, err := json.Marshal(value)
	if err != nil {
		panic(err)
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// Actor serializes same-actor submissions across processes inside the business
// transaction. Domain unique indexes additionally protect alternate writers.
func Actor(tx *gorm.DB, id uint) error {
	var u models.User
	return tx.Clauses(clause.Locking{Strength: "UPDATE"}).Select("id").First(&u, id).Error
}
func Status(err error, fallback int) int {
	if errors.Is(err, ErrConflict) {
		return 409
	}
	if errors.Is(err, ErrInvalid) {
		return 400
	}
	return fallback
}
