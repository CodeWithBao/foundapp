package health

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"os"
	"regexp"
	"strings"
	"time"
	"unifind-dntu/internal/buildinfo"
	"unifind-dntu/internal/database"
	"unifind-dntu/internal/models"
)

const Protocol = "unifind-ha-v1"
const SchemaContract = "unifind-schema-ha-v1"
const AccountPolicy = "rbac-v1"
const APIContract = "unifind-v1"

var noncePattern = regexp.MustCompile(`^[0-9a-f]{32}$`)

type Result struct {
	Status          string `json:"status"`
	DB              string `json:"db"`
	Schema          string `json:"schema"`
	SourceID        string `json:"source_id"`
	AuthFingerprint string `json:"auth_fingerprint"`
	Build           string `json:"build"`
	AccountPolicy   string `json:"account_policy"`
	APIContract     string `json:"api_contract"`
	SchemaContract  string `json:"schema_contract"`
	HAProtocol      string `json:"ha_protocol"`
	Proof           string `json:"proof,omitempty"`
}

func MAC(key, message string) string {
	h := hmac.New(sha256.New, []byte(key))
	h.Write([]byte(message))
	return hex.EncodeToString(h.Sum(nil))
}
func (r Result) Canonical(nonce string) string {
	return strings.Join([]string{"unifind-ready-v1", nonce, r.Status, r.DB, r.Schema, r.SourceID, r.AuthFingerprint, r.Build, r.AccountPolicy, r.APIContract, r.SchemaContract}, "\n")
}
func Check(ctx context.Context, db *gorm.DB) Result {
	ctx, cancel := context.WithTimeout(ctx, 800*time.Millisecond)
	defer cancel()
	r := Result{Status: "unavailable", DB: "unavailable", Schema: "unavailable", Build: buildinfo.Build(), AccountPolicy: AccountPolicy, APIContract: APIContract, SchemaContract: SchemaContract, HAProtocol: Protocol}
	if !database.Ready(ctx, db) {
		return r
	}
	r.DB = "ok"
	if !database.HASchemaReady(ctx, db) {
		return r
	}
	var markers []models.ServiceIdentity
	if db.WithContext(ctx).Where("key IN ?", []string{"account-source", "schema-contract"}).Find(&markers).Error != nil {
		return r
	}
	schema := ""
	for _, m := range markers {
		if m.Key == "account-source" {
			r.SourceID = m.Value
		}
		if m.Key == "schema-contract" {
			schema = m.Value
		}
	}
	if schema != SchemaContract || r.SourceID == "" || r.SourceID != os.Getenv("HA_DATABASE_ID") {
		return r
	}
	r.Schema = "ok"
	if len(os.Getenv("JWT_SECRET")) < 32 || r.Build == "" {
		return r
	}
	r.AuthFingerprint = MAC(os.Getenv("JWT_SECRET"), "unifind-ha-auth-v1\n"+r.SourceID+"\nHS256\n"+AccountPolicy)
	r.Status = "ok"
	return r
}
func Handler(db *gorm.DB) gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Header("Cache-Control", "no-store")
		r := Check(c.Request.Context(), db)
		nonce := c.GetHeader("X-Gateway-Challenge")
		secret := os.Getenv("ORIGIN_PROXY_SECRET")
		if noncePattern.MatchString(nonce) && secret != "" && hmac.Equal([]byte(c.GetHeader("X-Origin-Secret")), []byte(secret)) {
			r.Proof = MAC(secret, r.Canonical(nonce))
		}
		code := 503
		if r.Status == "ok" {
			code = 200
		}
		c.JSON(code, r)
	}
}
