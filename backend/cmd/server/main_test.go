package main

import (
	"slices"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

// Measure the production engine rather than counting textual registration sites:
// groups, loop registrations, and conditional alternatives affect the actual paths.
func TestLegacyRouteInventory(t *testing.T) {
	gin.SetMode(gin.TestMode)
	engine, closeRouter := newRouter(nil)
	t.Cleanup(closeRouter)

	inventory := make([]string, 0, 96)
	var probes []string
	apiCount := 0
	for _, route := range engine.Routes() {
		entry := route.Method + " " + route.Path
		inventory = append(inventory, entry)
		if strings.HasPrefix(route.Path, "/api/v1/") {
			apiCount++
		} else {
			probes = append(probes, entry)
		}
	}
	slices.Sort(inventory)
	slices.Sort(probes)
	t.Logf("%d registered routes (%d versioned API routes):\n%s", len(inventory), apiCount, strings.Join(inventory, "\n"))

	if len(inventory) != 96 || apiCount != 92 {
		t.Fatalf("got %d registered routes (%d versioned), want 96 (92 versioned)", len(inventory), apiCount)
	}
	if want := []string{"GET /api/health", "GET /api/ready", "GET /health", "GET /ready"}; !slices.Equal(probes, want) {
		t.Errorf("got non-versioned routes %v, want %v", probes, want)
	}
	if !slices.Contains(inventory, "GET /api/v1/users") {
		t.Error("missing the versioned operational user directory")
	}
}
