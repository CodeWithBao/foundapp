package database

import (
	"fmt"
	"github.com/jackc/pgx/v5"
	"gorm.io/gorm"
	"net"
	"os"
	"strconv"
	"strings"
	"time"
	"unifind-dntu/internal/buildinfo"
)

func RestrictedRuntime() bool {
	return os.Getenv("HA_MODE") == "true" || os.Getenv("GIN_MODE") == "release"
}
func ValidateRuntimeConfig() error {
	if RestrictedRuntime() {
		if os.Getenv("DB_AUTO_MIGRATE") != "false" || os.Getenv("DB_SEED") != "false" {
			return fmt.Errorf("HA/release requires DB_AUTO_MIGRATE=false and DB_SEED=false")
		}
		if err := ValidateAccountDatabaseConfig(os.Getenv("DB_DRIVER"), os.Getenv("DATABASE_URL"), true, os.Getenv("ALLOW_SQLITE_FALLBACK") == "true"); err != nil {
			return err
		}
	}
	if os.Getenv("HA_MODE") == "true" {
		if buildinfo.Build() == "" {
			return fmt.Errorf("HA requires valid immutable build revision")
		}
		if os.Getenv("HA_SSL_REQUIRED") != "true" {
			return fmt.Errorf("HA requires explicit HA_SSL_REQUIRED=true; private lab exception is separate")
		}
		if strings.ContainsAny(os.Getenv("HA_DATABASE_ID"), "\r\n") {
			return fmt.Errorf("invalid database identity")
		}
		if len(os.Getenv("JWT_SECRET")) < 32 || os.Getenv("HA_DATABASE_ID") == "" || os.Getenv("PROXY_SECURITY_ENABLED") != "true" || len(os.Getenv("ORIGIN_PROXY_SECRET")) < 32 {
			return fmt.Errorf("HA requires explicit database identity and strong shared authentication/origin configuration")
		}
	}
	if isPostgresURL(os.Getenv("DATABASE_URL")) {
		return ValidatePostgresTransport(os.Getenv("DATABASE_URL"))
	}
	return nil
}
func ValidatePostgresTransport(dsn string) error {
	cfg, err := pgx.ParseConfig(dsn)
	if err != nil {
		return fmt.Errorf("invalid PostgreSQL configuration")
	}
	if os.Getenv("HA_SSL_REQUIRED") == "true" || strings.Contains(strings.ToLower(cfg.Host), "supabase") {
		secure := cfg.TLSConfig != nil && !cfg.TLSConfig.InsecureSkipVerify && cfg.TLSConfig.ServerName != ""
		for _, f := range cfg.Fallbacks {
			if f.TLSConfig == nil || f.TLSConfig.InsecureSkipVerify {
				secure = false
			}
		}
		if !secure {
			ip := net.ParseIP(cfg.Host)
			local := cfg.Host == "localhost" || (ip != nil && (ip.IsLoopback() || ip.IsPrivate()))
			if !(os.Getenv("APP_ENV") == "localtest" && os.Getenv("HA_LOCAL_TEST_ALLOW_PRIVATE_PG") == "true" && local) {
				return fmt.Errorf("PostgreSQL requires sslmode=verify-full")
			}
		}
	}
	mode := os.Getenv("DB_POOL_MODE")
	if mode != "" && mode != "session" && mode != "transaction" {
		return fmt.Errorf("DB_POOL_MODE must be session or transaction")
	}
	return nil
}
func poolInt(name string, defaultValue, min, max int) (int, error) {
	v := os.Getenv(name)
	if v == "" {
		return defaultValue, nil
	}
	n, e := strconv.Atoi(v)
	if e != nil || n < min || n > max {
		return 0, fmt.Errorf("invalid %s", name)
	}
	return n, nil
}
func ConfigurePool(db *gorm.DB) error {
	open, e := poolInt("DB_MAX_OPEN_CONNS", 10, 1, 100)
	if e != nil {
		return e
	}
	idle, e := poolInt("DB_MAX_IDLE_CONNS", 5, 0, 100)
	if e != nil {
		return e
	}
	if idle > open {
		return fmt.Errorf("idle pool exceeds open pool")
	}
	lifetime, e := poolInt("DB_CONN_MAX_LIFETIME_SECONDS", 300, 1, 3600)
	if e != nil {
		return e
	}
	p, e := db.DB()
	if e != nil {
		return fmt.Errorf("SQL pool unavailable")
	}
	p.SetMaxOpenConns(open)
	p.SetMaxIdleConns(idle)
	p.SetConnMaxLifetime(time.Duration(lifetime) * time.Second)
	return nil
}
