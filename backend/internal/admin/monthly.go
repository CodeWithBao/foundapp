package admin

import (
	"fmt"
	"github.com/gin-gonic/gin"
	"time"
	"unifind-dntu/internal/models"
	"unifind-dntu/pkg/response"
)

type MonthlyStatsDTO struct {
	Month string `json:"month"`
	Lost  int64  `json:"lost"`
	Found int64  `json:"found"`
}

// Aggregate in SQL rather than loading every item. CASE ranges keep UTC month
// boundaries consistent on SQLite/PostgreSQL without depending on DB timezone.
func (r *adminRepository) GetMonthlyStats() ([]MonthlyStatsDTO, error) {
	year := time.Now().UTC().Year()
	start := time.Date(year, 1, 1, 0, 0, 0, 0, time.UTC)
	rows := make([]MonthlyStatsDTO, 12)
	for i := range rows {
		from, to := start.AddDate(0, i, 0), start.AddDate(0, i+1, 0)
		var counts struct {
			Lost  int64
			Found int64
		}
		err := r.db.Model(&models.Item{}).Select("COALESCE(SUM(CASE WHEN type = ? THEN 1 ELSE 0 END),0) AS lost, COALESCE(SUM(CASE WHEN type = ? THEN 1 ELSE 0 END),0) AS found", models.ItemTypeLost, models.ItemTypeFound).Where("created_at >= ? AND created_at < ?", from, to).Scan(&counts).Error
		if err != nil {
			return nil, err
		}
		rows[i] = MonthlyStatsDTO{Month: fmt.Sprintf("T%d", i+1), Lost: counts.Lost, Found: counts.Found}
	}
	return rows, nil
}
func (s *adminService) GetMonthlyStats() ([]MonthlyStatsDTO, error) {
	v, e := s.repo.GetMonthlyStats()
	return v, safeError(e)
}
func (h *AdminHandler) GetMonthlyStats(c *gin.Context) {
	v, e := h.adminService.GetMonthlyStats()
	if e != nil {
		fail(c, e)
		return
	}
	response.Success(c, 200, "Monthly stats retrieved", v)
}
