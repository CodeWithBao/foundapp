package middleware

import (
	"bytes"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func TestSafeRequestLogAndRecoveryDoNotLeakSecrets(t *testing.T) {
	gin.SetMode(gin.TestMode)
	var output bytes.Buffer
	router := gin.New()
	router.Use(SafeRequestLog(&output), SafeRecovery())
	router.POST("/things/:id", func(c *gin.Context) { panic("PRIVATE_PANIC_BODY") })
	request := httptest.NewRequest("POST", "/things/PRIVATE_PATH_ID?token=PRIVATE_QUERY", strings.NewReader("PRIVATE_REQUEST_BODY"))
	request.Header.Set("Authorization", "Bearer PRIVATE_TOKEN")
	request.Header.Set("X-Origin-Secret", "PRIVATE_ORIGIN_SECRET")
	request.Header.Set("X-Request-ID", "PRIVATE_FAKE_TRACE")
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	if response.Code != 500 {
		t.Fatal(response.Code)
	}
	if strings.Contains(output.String(), "PRIVATE_") || strings.Contains(response.Body.String(), "PRIVATE_") {
		t.Fatal("sensitive data leaked")
	}
	if !strings.Contains(output.String(), `"route":"/things/:id"`) || !strings.Contains(output.String(), `"status":500`) {
		t.Fatal(output.String())
	}
}
