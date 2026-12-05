// ha-schema is an explicit operator command. The default is read-only.
package main

import (
	"context"
	"flag"
	"fmt"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"os"
	"strings"
	"time"
	"unifind-dntu/internal/database"
	"unifind-dntu/internal/health"
	"unifind-dntu/internal/models"
)

func main() {
	apply := flag.Bool("apply", false, "apply reviewed additive schema changes")
	target := flag.String("database-url", "", "explicit PostgreSQL target (prefer file to avoid shell history)")
	file := flag.String("database-url-file", "", "file containing explicit PostgreSQL target")
	environment := flag.String("environment", "", "required target environment: localtest, staging, production")
	production := flag.Bool("allow-production-apply", false, "separate operator authorization for production apply")
	source := flag.String("database-id", "", "expected persistent account source marker")
	flag.Parse()
	if *file != "" {
		if *target != "" {
			fatal("choose one explicit target")
		}
		b, e := os.ReadFile(*file)
		if e != nil {
			fatal("target file unavailable")
		}
		*target = strings.TrimSpace(string(b))
	}
	if *target == "" || (!strings.HasPrefix(*target, "postgres://") && !strings.HasPrefix(*target, "postgresql://")) {
		fatal("explicit PostgreSQL URL/file required; environment DATABASE_URL is not used")
	}
	if *environment != "localtest" && *environment != "staging" && *environment != "production" {
		fatal("explicit target environment required")
	}
	if *apply && *environment == "production" && !*production {
		fatal("production apply requires separate operator authorization")
	}
	if *environment != "localtest" {
		os.Setenv("HA_SSL_REQUIRED", "true")
	}
	if database.ValidatePostgresTransport(*target) != nil {
		fatal("target transport configuration rejected")
	}
	db, e := gorm.Open(postgres.Open(*target), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if e != nil {
		fatal("target unavailable")
	}
	if database.ConfigurePool(db) != nil {
		fatal("pool configuration rejected")
	}
	p, _ := db.DB()
	defer p.Close()
	if *apply {
		if *source == "" || strings.ContainsAny(*source, "\r\n") {
			fatal("explicit database-id required")
		}
		if database.PreflightHAIdentity(db, *source, health.SchemaContract) != nil {
			fatal("identity preflight refused; no schema changes applied")
		}
		if database.PreflightHAApply(db) != nil {
			fatal("handover preflight rejected; operator review required")
		}
		if database.AutoMigrate(db) != nil {
			fatal("schema apply failed; operator review required")
		}
		e = db.Transaction(func(tx *gorm.DB) error {
			for _, m := range []models.ServiceIdentity{{Key: "account-source", Value: *source}, {Key: "schema-contract", Value: health.SchemaContract}} {
				var existing models.ServiceIdentity
				result := tx.Where("key = ?", m.Key).Limit(1).Find(&existing)
				if result.Error != nil {
					return result.Error
				}
				if result.RowsAffected > 0 {
					if existing.Value != m.Value {
						return fmt.Errorf("marker conflict")
					}
					continue
				}
				if err := tx.Create(&m).Error; err != nil {
					return err
				}
			}
			return nil
		})
		if e != nil {
			fatal("identity provisioning refused; existing markers never overwritten")
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if !database.HASchemaReady(ctx, db) {
		fatal("schema unavailable")
	}
	var markers []models.ServiceIdentity
	if db.WithContext(ctx).Find(&markers).Error != nil {
		fatal("identity markers unavailable")
	}
	foundSource, foundSchema := false, false
	for _, m := range markers {
		if m.Key == "account-source" && m.Value != "" && (*source == "" || m.Value == *source) {
			foundSource = true
		}
		if m.Key == "schema-contract" && m.Value == health.SchemaContract {
			foundSchema = true
		}
	}
	if !foundSource || !foundSchema {
		fatal("identity marker contract mismatch")
	}
	fmt.Println("schema ok")
}
func fatal(message string) { fmt.Fprintln(os.Stderr, message); os.Exit(1) }
