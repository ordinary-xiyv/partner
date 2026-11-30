package partner

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"

	"partner/internal/common"
	"partner/internal/model"
)

// PartnerLifetimeConsumption is the current merchant's users.used_quota total.
// It follows the same current-merchant and role scope as billing/summary.
type PartnerLifetimeConsumption struct {
	TotalQuota     int64   `json:"total_quota"`
	TotalAmountCNY float64 `json:"total_amount_cny"`
}

func QueryPartnerLifetimeConsumption(merchantID int64) (PartnerLifetimeConsumption, error) {
	if merchantID <= 0 {
		return PartnerLifetimeConsumption{}, errors.New("invalid merchant ID")
	}
	var row struct{ Quota int64 }
	err := model.DB.Table("users").
		Where("merchant_id = ? AND role IN ?", merchantID, []int{common.RoleGuestUser, common.RoleCommonUser}).
		Select("COALESCE(SUM(used_quota), 0) AS quota").Scan(&row).Error
	if err != nil {
		return PartnerLifetimeConsumption{}, err
	}
	return PartnerLifetimeConsumption{TotalQuota: row.Quota, TotalAmountCNY: partnerQuotaCNY(row.Quota)}, nil
}

// PartnerLifetimeConsumptionAPI GET /api/partner/billing/lifetime
func PartnerLifetimeConsumptionAPI(c *gin.Context) {
	result, err := QueryPartnerLifetimeConsumption(c.GetInt64("partner_merchant_id"))
	if err != nil {
		partnerError(c, http.StatusInternalServerError, "查询历史消耗失败")
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": result})
}
