package database

import (
	"strings"
	"testing"
)

func TestHATransportPolicy(t *testing.T) {
	t.Setenv("HA_SSL_REQUIRED", "true")
	t.Setenv("APP_ENV", "staging")
	t.Setenv("HA_LOCAL_TEST_ALLOW_PRIVATE_PG", "")
	for _, mode := range []string{"disable", "require", "prefer", "verify-ca"} {
		err := ValidatePostgresTransport("postgres://dummy:do-not-log@127.0.0.1/test?sslmode=" + mode)
		if err == nil {
			t.Fatalf("accepted insecure mode %s", mode)
		}
		if strings.Contains(err.Error(), "do-not-log") {
			t.Fatal("secret leaked")
		}
	}
	if err := ValidatePostgresTransport("postgres://dummy:dummy@db.example.test/test?sslmode=verify-full"); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HA_LOCAL_TEST_ALLOW_PRIVATE_PG", "true")
	if ValidatePostgresTransport("postgres://dummy:dummy@127.0.0.1/test?sslmode=disable") == nil {
		t.Fatal("lab exception enabled in staging")
	}
	t.Setenv("APP_ENV", "localtest")
	if err := ValidatePostgresTransport("postgres://dummy:dummy@127.0.0.1/test?sslmode=disable"); err != nil {
		t.Fatal(err)
	}
	if ValidatePostgresTransport("postgres://dummy:dummy@remote.example.test/test?sslmode=disable") == nil {
		t.Fatal("remote exception accepted")
	}
}
func TestHAStartupExplicitReadOnly(t *testing.T) {
	t.Setenv("HA_MODE", "true")
	t.Setenv("GIN_MODE", "")
	t.Setenv("DB_DRIVER", "postgres")
	t.Setenv("DATABASE_URL", "postgres://dummy:dummy@localhost/test?sslmode=verify-full")
	t.Setenv("ALLOW_SQLITE_FALLBACK", "false")
	t.Setenv("DB_AUTO_MIGRATE", "false")
	t.Setenv("DB_SEED", "false")
	t.Setenv("JWT_SECRET", strings.Repeat("j", 32))
	t.Setenv("ORIGIN_PROXY_SECRET", strings.Repeat("s", 32))
	t.Setenv("HA_DATABASE_ID", "lab")
	t.Setenv("BUILD_ID", "abcdef0123456789")
	t.Setenv("HA_SSL_REQUIRED", "true")
	t.Setenv("PROXY_SECURITY_ENABLED", "true")
	if e := ValidateRuntimeConfig(); e != nil {
		t.Fatal(e)
	}
	for _, name := range []string{"DB_AUTO_MIGRATE", "DB_SEED"} {
		t.Setenv(name, "true")
		if ValidateRuntimeConfig() == nil {
			t.Fatalf("%s startup write accepted", name)
		}
		t.Setenv(name, "false")
	}
}
