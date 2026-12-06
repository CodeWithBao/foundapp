package main

import (
	"log"
	"os"

	"unifind-dntu/internal/admin"
	"unifind-dntu/internal/auth"
	"unifind-dntu/internal/category"
	"unifind-dntu/internal/chat"
	"unifind-dntu/internal/chatbot"
	"unifind-dntu/internal/claim"
	"unifind-dntu/internal/database"
	"unifind-dntu/internal/health"
	"unifind-dntu/internal/item"
	"unifind-dntu/internal/location"
	"unifind-dntu/internal/matching"
	"unifind-dntu/internal/middleware"
	"unifind-dntu/internal/models"
	"unifind-dntu/internal/notification"
	"unifind-dntu/internal/patterns/facade"
	"unifind-dntu/internal/patterns/observer"
	"unifind-dntu/internal/report"
	"unifind-dntu/internal/saveditem"
	"unifind-dntu/internal/statistics"
	"unifind-dntu/internal/ticket"
	"unifind-dntu/internal/upload"
	"unifind-dntu/internal/user"

	"github.com/gin-gonic/gin"
	"github.com/joho/godotenv"
	"gorm.io/gorm"
)

func main() {
	if err := godotenv.Load(); err != nil {
		log.Println("[INFO] No .env file found or error loading, using system environment variables")
	}

	if os.Getenv("HA_MODE") == "true" && len(os.Getenv("JWT_SECRET")) < 32 {
		log.Fatal("[HA] Explicit shared JWT_SECRET of at least 32 bytes required")
	}

	// Fail-fast security validation
	if os.Getenv("PROXY_SECURITY_ENABLED") == "true" || os.Getenv("PROXY_SECURITY_ENABLED") == "1" {
		if os.Getenv("ORIGIN_PROXY_SECRET") == "" {
			log.Fatalf("[FATAL] PROXY_SECURITY_ENABLED is enabled, but ORIGIN_PROXY_SECRET is empty. Startup aborted.")
		}
		log.Println("[SECURITY] Proxy security enabled with X-Origin-Secret validation")
	}

	if err := database.ValidateRuntimeConfig(); err != nil {
		log.Fatal(err)
	}
	db := database.InitDB()
	if database.StartupEnabled("DB_SEED") {
		database.SeedData(db)
	}

	r, closeRouter := newRouter(db)
	defer closeRouter()
	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}

	log.Printf("[SERVER] Starting UniFind DNTU Backend on port %s...", port)
	if err := r.Run(":" + port); err != nil {
		log.Fatalf("[SERVER Fatal] Failed to start server: %v", err)
	}
}

func newRouter(db *gorm.DB) (*gin.Engine, func()) {
	// Setup Observer Subject and Notification Observer
	notifier := &observer.Subject{}
	notifObserver := observer.NewNotificationObserver(db)
	notifier.Register(notifObserver)

	// Repositories and Services
	userAuthRepo := auth.NewUserRepository(db)
	authService := auth.NewAuthService(userAuthRepo)
	authHandler := auth.NewAuthHandler(authService)

	userRepo := user.NewUserRepository(db)
	userService := user.NewUserService(userRepo)
	userHandler := user.NewUserHandler(userService)

	itemRepo := item.NewItemRepository(db)
	itemService := item.NewItemService(itemRepo, notifier)
	itemHandler := item.NewItemHandler(itemService)
	uploadHandler := upload.NewHandler(db)

	claimFacade := facade.NewClaimFacade(db, notifier)
	claimRepo := claim.NewClaimRepository(db)
	claimHandler := claim.NewClaimHandler(claimFacade, claimRepo)

	matchingRepo := matching.NewMatchingRepository(db)
	matchingService := matching.NewMatchingService(matchingRepo)
	matchingHandler := matching.NewMatchingHandler(matchingService)

	notifRepo := notification.NewNotificationRepository(db)
	notifService := notification.NewNotificationService(notifRepo)
	notifHandler := notification.NewNotificationHandler(notifService)

	catRepo := category.NewCategoryRepository(db)
	catService := category.NewCategoryService(catRepo)
	catHandler := category.NewCategoryHandler(catService)

	locRepo := location.NewLocationRepository(db)
	locService := location.NewLocationService(locRepo)
	locHandler := location.NewLocationHandler(locService)

	adminRepo := admin.NewAdminRepository(db)
	adminService := admin.NewAdminService(adminRepo)
	adminHandler := admin.NewAdminHandler(adminService)

	reportRepo := report.NewReportRepository(db)
	reportService := report.NewReportService(reportRepo)
	reportHandler := report.NewReportHandler(reportService)

	chatbotService := chatbot.NewChatbotService()
	chatbotHandler := chatbot.NewChatbotHandler(chatbotService)

	chatRepo := chat.NewRepository(db)
	chatService := chat.NewService(chatRepo)
	chatHandler := chat.NewHandler(chatService)

	r := gin.New()
	r.Use(middleware.SafeRequestLog(log.Writer()), middleware.SafeRecovery())
	r.MaxMultipartMemory = 12 << 20
	r.Use(middleware.CORSMiddleware())

	r.SetTrustedProxies(nil)
	for _, path := range []string{"/health", "/api/health", "/ready", "/api/ready"} {
		r.GET(path, middleware.ProxySecretMiddleware(), health.Handler(db))
	}

	apiV1 := r.Group("/api/v1")
	apiV1.Use(middleware.ProxySecretMiddleware())
	apiV1.Use(func(c *gin.Context) {
		c.Header("Cache-Control", "private, no-store")
		c.Next()
	})
	statisticsHandler := statistics.NewHandler(db)
	statisticsHandler.RegisterRoutes(apiV1)
	authMiddleware := middleware.AuthRequired(db)
	apiV1.GET("/admin/failover/authorize", authMiddleware, middleware.RequirePermission(models.PermissionSystemConfigure), func(c *gin.Context) {
		c.JSON(200, gin.H{"data": gin.H{"authorized": true, "permission": "system.configure", "user_id": c.GetUint("user_id")}})
	})
	apiV1.GET("/admin/server-status", authMiddleware, middleware.RequirePermission(models.PermissionSystemConfigure), func(c *gin.Context) { c.JSON(503, gin.H{"error": "Gateway registry unavailable"}) })
	requireStaff := middleware.RequirePermission(models.PermissionClaimsReview)
	requireDirectory := middleware.RequireRole(models.RoleStaff, models.RoleAdmin)
	requireSystem := middleware.RequirePermission(models.PermissionSystemConfigure)
	requireAdmin := middleware.RequireRole(models.RoleAdmin)
	requireModeration := middleware.RequirePermission(models.PermissionContentModerate)

	// Rate limiters for security against brute-force & spam
	authRateLimit := middleware.RateLimitMiddleware(10, 10)
	createItemRateLimit := middleware.RateLimitMiddleware(20, 20)
	uploadImageRateLimit := middleware.RateLimitMiddleware(40, 40)
	chatMessageRateLimit := middleware.RateLimitMiddleware(60, 60)

	authHandler.RegisterRoutes(apiV1, authMiddleware, authRateLimit)
	userHandler.RegisterRoutes(apiV1, authMiddleware, requireDirectory)
	itemHandler.RegisterRoutes(apiV1, authMiddleware, createItemRateLimit, middleware.OptionalAuth(db))
	uploadHandler.RegisterRoutes(apiV1, authMiddleware, uploadImageRateLimit)
	claimHandler.RegisterRoutes(apiV1, authMiddleware, requireStaff)
	matchingHandler.RegisterRoutes(apiV1, authMiddleware)
	notifHandler.RegisterRoutes(apiV1, authMiddleware)
	ticket.NewHandler(db).RegisterRoutes(apiV1, authMiddleware)
	saveditem.NewHandler(db).RegisterRoutes(apiV1, authMiddleware)
	catHandler.RegisterRoutes(apiV1, authMiddleware, requireSystem)
	locHandler.RegisterRoutes(apiV1, authMiddleware, requireSystem)
	adminHandler.RegisterRoutes(apiV1, authMiddleware, requireAdmin)
	reportHandler.RegisterRoutes(apiV1, authMiddleware, requireModeration)
	chatHandler.RegisterRoutes(apiV1, authMiddleware, chatMessageRateLimit)
	chatbotHandler.RegisterRoutes(apiV1, middleware.OptionalAuth(db))

	return r, statisticsHandler.Close
}
