package partner

import (
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"

	"partner/internal/common"
	"partner/internal/model"
)

type partnerQuotaAccount struct {
	MerchantID     int64 `json:"merchant_id" gorm:"column:merchant_id"`
	AvailableQuota int64 `json:"available_quota" gorm:"column:available_quota"`
}

type partnerQuotaTransaction struct {
	ID                    int64     `json:"id" gorm:"column:id"`
	OperationID           string    `json:"operation_id" gorm:"column:operation_id"`
	MerchantID            int64     `json:"merchant_id" gorm:"column:merchant_id"`
	UserID                *int64    `json:"user_id" gorm:"column:user_id"`
	Kind                  string    `json:"kind" gorm:"column:kind"`
	AmountQuota           int64     `json:"amount_quota" gorm:"column:amount_quota"`
	MerchantBalanceBefore int64     `json:"merchant_balance_before" gorm:"column:merchant_balance_before"`
	MerchantBalanceAfter  int64     `json:"merchant_balance_after" gorm:"column:merchant_balance_after"`
	UserBalanceBefore     *int64    `json:"user_balance_before" gorm:"column:user_balance_before"`
	UserBalanceAfter      *int64    `json:"user_balance_after" gorm:"column:user_balance_after"`
	Remark                string    `json:"remark" gorm:"column:remark"`
	CreatedAt             time.Time `json:"created_at" gorm:"column:created_at"`
	/*
	 * Username 由 LEFT JOIN users 带出，只用于流水列表展示「用户名（ID）」。
	 *
	 * 用 LEFT JOIN 而不是 INNER：平台入池/调减这两类流水 user_id 为 NULL，
	 * INNER JOIN 会把它们整行吞掉 —— 总池流水里最重要的「谁把钱打进池子」
	 * 反而看不见。用户被物理删除后同理，历史流水仍要能查。
	 *
	 * COALESCE 到空串而不是留 NULL：前端拿到的就是 string，
	 * 少一层判空；空串在界面上按「无用户名，只显示 #ID」处理。
	 */
	Username string `json:"username" gorm:"column:username"`
}

func partnerPoolID(c *gin.Context) (int64, bool) {
	id := c.GetInt64("partner_merchant_id")
	if id <= 1 {
		partnerError(c, http.StatusConflict, "自营商户不使用分销总池")
		return 0, false
	}
	return id, true
}

func PartnerQuotaAPI(c *gin.Context) {
	id, ok := partnerPoolID(c)
	if !ok {
		return
	}
	var account partnerQuotaAccount
	if err := model.DB.Table("lc_distribution_merchant_quota_accounts").Where("merchant_id = ?", id).Take(&account).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			partnerError(c, http.StatusNotFound, "商户总池不存在")
			return
		}
		partnerError(c, http.StatusInternalServerError, "查询总池失败")
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": account})
}

func PartnerQuotaTransactionsAPI(c *gin.Context) {
	id, ok := partnerPoolID(c)
	if !ok {
		return
	}
	page, _ := strconv.Atoi(c.DefaultQuery("page", "1"))
	if page < 1 {
		page = 1
	}
	if page > 1000000 {
		page = 1000000
	}
	pageSize, _ := strconv.Atoi(c.DefaultQuery("page_size", "20"))
	if pageSize < 1 || pageSize > 100 {
		pageSize = 20
	}
	/*
	 * ★ 条件必须写全限定列名。
	 *
	 * 下面 LEFT JOIN 的 users 表也有 merchant_id 列，只写 `merchant_id = ?`
	 * 会让 PG/sqlite 报 "ambiguous column name: merchant_id" —— 200 的接口
	 * 直接变 500。Count 和 Find 共用这个 query，两处一起改，
	 * 漏一处就是「总数有了、列表 500」。
	 */
	q := model.DB.Table("lc_distribution_merchant_quota_transactions").
		Where("lc_distribution_merchant_quota_transactions.merchant_id = ?", id)
	var total int64
	if err := q.Count(&total).Error; err != nil {
		partnerError(c, http.StatusInternalServerError, "查询总池流水失败")
		return
	}
	/*
	 * ★ 次级排序固定 id DESC。
	 *
	 * created_at 是秒级精度，同一秒内的多条流水（批量划拨、连续调池）
	 * 时间戳完全相同。只按 created_at 排时同值行顺序由 PG 执行计划决定，
	 * 翻页会出现「第 2 页又看到第 1 页的行」或漏行。id 单调递增，
	 * 作为 tiebreaker 能给出稳定全序。
	 */
	items := make([]partnerQuotaTransaction, 0)
	if err := q.
		Select("lc_distribution_merchant_quota_transactions.*, COALESCE(ledger_user.username, '') AS username").
		Joins("LEFT JOIN users AS ledger_user ON ledger_user.id = lc_distribution_merchant_quota_transactions.user_id").
		Order("lc_distribution_merchant_quota_transactions.created_at DESC, lc_distribution_merchant_quota_transactions.id DESC").
		Offset((page - 1) * pageSize).Limit(pageSize).Find(&items).Error; err != nil {
		partnerError(c, http.StatusInternalServerError, "查询总池流水失败")
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{"items": items, "total": total, "page": page, "page_size": pageSize}})
}

func PartnerUserQuotaAPI(c *gin.Context) {
	merchantID, ok := partnerPoolID(c)
	if !ok {
		return
	}
	userID, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil || userID <= 0 {
		partnerError(c, http.StatusBadRequest, "用户 ID 无效")
		return
	}
	var row struct {
		ID    int64
		Quota int64
	}
	if err := model.DB.Table("users").Select("id, quota").Where("id = ? AND merchant_id = ? AND deleted_at IS NULL AND role IN ?", userID, merchantID, []int{common.RoleGuestUser, common.RoleCommonUser}).Take(&row).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			partnerError(c, http.StatusNotFound, "用户不存在")
			return
		}
		partnerError(c, http.StatusInternalServerError, "查询用户余额失败")
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{"user_id": row.ID, "quota": row.Quota}})
}
