package partner

import (
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"partner/internal/common"
	"partner/internal/model"
)

var personalRatePattern = regexp.MustCompile(`^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,6})?$`)
var errModelDiscountNotGranted = errors.New("该模型未获主站折扣授权")

type personalDiscountRule struct {
	CatalogModelID      int64     `json:"catalog_model_id" gorm:"column:catalog_model_id"`
	CreatedByMerchantID int64     `json:"-" gorm:"column:created_by_merchant_id"`
	ID                  int64     `json:"id" gorm:"column:id"`
	MerchantID          int64     `json:"merchant_id" gorm:"column:merchant_id"`
	UserID              int64     `json:"user_id" gorm:"column:user_id"`
	ModelName           string    `json:"model_name" gorm:"column:model_name"`
	Rate                string    `json:"rate" gorm:"column:rate"`
	Note                string    `json:"note" gorm:"column:note"`
	EffectiveFrom       time.Time `json:"effective_from" gorm:"column:effective_from"`
	CreatedAt           time.Time `json:"created_at" gorm:"column:created_at"`
}

type availableDiscountModel struct {
	CatalogModelID int64  `json:"catalog_model_id" gorm:"column:catalog_model_id"`
	ModelName      string `json:"model_name" gorm:"column:model_name"`
	MinRate        string `json:"min_rate" gorm:"column:min_rate"`
}

type personalDiscountInput struct {
	CatalogModelID int64  `json:"catalog_model_id"`
	Rate           string `json:"rate"`
	Note           string `json:"note"`
}

func parsePersonalRate(value string) (*big.Rat, bool) {
	if len(value) > 64 || !personalRatePattern.MatchString(value) {
		return nil, false
	}
	rate, ok := new(big.Rat).SetString(value)
	return rate, ok && rate.Sign() > 0 && rate.Cmp(big.NewRat(2, 1)) <= 0
}

func personalDiscountUserID(c *gin.Context) (int64, int64, bool) {
	merchantID := c.GetInt64("partner_merchant_id")
	userID, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if merchantID <= 1 || err != nil || userID <= 0 {
		partnerError(c, http.StatusBadRequest, "用户或商户 ID 无效")
		return 0, 0, false
	}
	return merchantID, userID, true
}

func PartnerPersonalDiscountsAPI(c *gin.Context) {
	merchantID, userID, ok := personalDiscountUserID(c)
	if !ok {
		return
	}
	var count int64
	err := model.DB.Table("users AS u").Joins("JOIN lc_user_ext AS e ON e.user_id = u.id").
		Where("u.id = ? AND u.merchant_id = ? AND u.deleted_at IS NULL AND u.role IN ? AND e.account_type = ? AND COALESCE(e.org_id, 0) = 0", userID, merchantID,
			[]int{common.RoleGuestUser, common.RoleCommonUser}, "individual").Count(&count).Error
	if err != nil {
		partnerError(c, http.StatusInternalServerError, "查询客户失败")
		return
	}
	if count != 1 {
		partnerError(c, http.StatusNotFound, "个人客户不存在")
		return
	}
	available := make([]availableDiscountModel, 0)
	if err := model.DB.Table("lc_distribution_merchant_model_discount_grants AS g").
		Select("g.catalog_model_id, c.display_name AS model_name, g.min_rate").
		Joins("JOIN lc_model_catalog AS c ON c.id = g.catalog_model_id").
		Where("g.merchant_id = ? AND c.deleted_at IS NULL AND c.enabled = ? AND c.callable = ? AND c.listed = ?", merchantID, true, true, true).
		Order("c.display_name").Find(&available).Error; err != nil {
		partnerError(c, http.StatusInternalServerError, "查询商户可配置模型失败")
		return
	}
	items := make([]personalDiscountRule, 0)
	if err := model.DB.Table("lc_distribution_user_model_discount_rules AS r").
		Select("r.id, r.merchant_id, r.user_id, r.catalog_model_id, c.display_name AS model_name, r.rate, r.note, r.effective_from, r.created_at, r.created_by_merchant_id").Joins("JOIN lc_distribution_merchant_model_discount_grants AS g ON g.merchant_id = r.merchant_id AND g.catalog_model_id = r.catalog_model_id").
		Joins("JOIN lc_model_catalog AS c ON c.id = g.catalog_model_id").
		Where("r.merchant_id = ? AND r.user_id = ? AND r.effective_to IS NULL AND c.deleted_at IS NULL AND c.enabled = ? AND c.callable = ? AND c.listed = ?", merchantID, userID, true, true, true).
		Order("c.display_name, r.id").Find(&items).Error; err != nil {
		partnerError(c, http.StatusInternalServerError, "查询模型折扣失败")
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{"available_models": available, "items": items}})
}

func PartnerSetPersonalDiscountAPI(c *gin.Context) {
	merchantID, userID, ok := personalDiscountUserID(c)
	if !ok {
		return
	}
	var input personalDiscountInput
	if err := c.ShouldBindJSON(&input); err != nil {
		partnerError(c, http.StatusBadRequest, "请求参数错误")
		return
	}
	input.Rate = strings.TrimSpace(input.Rate)
	input.Note = strings.TrimSpace(input.Note)
	rate, valid := parsePersonalRate(input.Rate)
	if !valid || input.CatalogModelID <= 0 || len(input.Note) > 500 {
		partnerError(c, http.StatusBadRequest, "目录模型、比例或备注无效")
		return
	}
	var saved personalDiscountRule
	err := model.DB.Transaction(func(tx *gorm.DB) error {
		var merchant struct {
			ID           int64
			MerchantCode string
		}
		if err := tx.Table("lc_distribution_merchants").Clauses(clause.Locking{Strength: "UPDATE"}).Select("id, merchant_code").Where("id = ?", merchantID).Take(&merchant).Error; err != nil {
			return err
		}
		var user struct{ ID int64 }
		if err := tx.Table("users").Clauses(clause.Locking{Strength: "UPDATE"}).Select("id").Where("id = ? AND merchant_id = ? AND deleted_at IS NULL AND role IN ?", userID, merchantID, []int{common.RoleGuestUser, common.RoleCommonUser}).Take(&user).Error; err != nil {
			return err
		}
		var ext struct {
			AccountType string
			OrgID       int64
		}
		if err := tx.Table("lc_user_ext").Select("account_type, org_id").Where("user_id = ?", userID).Take(&ext).Error; err != nil {
			return err
		}
		if ext.AccountType != "individual" || ext.OrgID != 0 {
			return errors.New("仅个人账号可配置折扣")
		}
		var grant availableDiscountModel
		if err := tx.Table("lc_distribution_merchant_model_discount_grants AS g").
			Select("g.catalog_model_id, c.display_name AS model_name, g.min_rate").
			Joins("JOIN lc_model_catalog AS c ON c.id = g.catalog_model_id").
			Where("g.merchant_id = ? AND g.catalog_model_id = ? AND c.deleted_at IS NULL AND c.enabled = ? AND c.callable = ? AND c.listed = ?", merchantID, input.CatalogModelID, true, true, true).
			Take(&grant).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return errModelDiscountNotGranted
			}
			return err
		}
		floor, valid := new(big.Rat).SetString(grant.MinRate)
		if !valid || rate.Cmp(floor) < 0 {
			return errors.New("折扣比例低于该模型的平台下限")
		}
		now := time.Now()
		var old personalDiscountRule
		oldErr := tx.Table("lc_distribution_user_model_discount_rules").Where("merchant_id = ? AND user_id = ? AND catalog_model_id = ? AND effective_to IS NULL", merchantID, userID, input.CatalogModelID).Take(&old).Error
		if oldErr != nil && !errors.Is(oldErr, gorm.ErrRecordNotFound) {
			return oldErr
		}
		if oldErr == nil {
			if err := tx.Table("lc_distribution_user_model_discount_rules").Where("id = ?", old.ID).Update("effective_to", now).Error; err != nil {
				return err
			}
		}
		saved = personalDiscountRule{CreatedByMerchantID: merchantID, MerchantID: merchantID, UserID: userID, CatalogModelID: grant.CatalogModelID, ModelName: grant.ModelName, Rate: input.Rate, Note: input.Note, EffectiveFrom: now, CreatedAt: now}
		if err := tx.Table("lc_distribution_user_model_discount_rules").Create(&saved).Error; err != nil {
			return err
		}
		detail, _ := json.Marshal(map[string]any{"merchant_id": merchantID, "user_id": userID, "catalog_model_id": grant.CatalogModelID, "model_name": grant.ModelName, "before": old.Rate, "after": input.Rate, "rule_id": saved.ID})
		return tx.Table("lc_audit_logs").Create(map[string]any{"user_id": nil, "username": merchant.MerchantCode, "action": "set", "resource": "personal_model_discount", "resource_id": fmt.Sprint(saved.ID), "detail": string(detail), "ip": c.ClientIP(), "user_agent": c.Request.UserAgent(), "created_at": time.Now().Unix()}).Error
	})
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			partnerError(c, http.StatusNotFound, "个人客户不存在")
			return
		}
		if errors.Is(err, errModelDiscountNotGranted) {
			partnerError(c, http.StatusForbidden, err.Error())
			return
		}
		if strings.Contains(err.Error(), "折扣比例") || strings.Contains(err.Error(), "个人账号") {
			partnerError(c, http.StatusConflict, err.Error())
			return
		}
		partnerError(c, http.StatusInternalServerError, "保存模型折扣失败")
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": saved})
}

func PartnerDisablePersonalDiscountAPI(c *gin.Context) {
	merchantID, userID, ok := personalDiscountUserID(c)
	if !ok {
		return
	}
	var input struct {
		CatalogModelID int64 `json:"catalog_model_id"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		partnerError(c, http.StatusBadRequest, "请求参数错误")
		return
	}
	if input.CatalogModelID <= 0 {
		partnerError(c, http.StatusBadRequest, "目录模型 ID 无效")
		return
	}
	err := model.DB.Transaction(func(tx *gorm.DB) error {
		var merchant struct{ MerchantCode string }
		if err := tx.Table("lc_distribution_merchants").Clauses(clause.Locking{Strength: "UPDATE"}).Select("merchant_code").Where("id = ?", merchantID).Take(&merchant).Error; err != nil {
			return err
		}
		var user struct{ ID int64 }
		if err := tx.Table("users").Clauses(clause.Locking{Strength: "UPDATE"}).Select("id").Where("id = ? AND merchant_id = ? AND deleted_at IS NULL", userID, merchantID).Take(&user).Error; err != nil {
			return err
		}
		var ext struct {
			AccountType string
			OrgID       int64
		}
		if err := tx.Table("lc_user_ext").Select("account_type, org_id").Where("user_id = ?", userID).Take(&ext).Error; err != nil {
			return err
		}
		if ext.AccountType != "individual" || ext.OrgID != 0 {
			return gorm.ErrRecordNotFound
		}
		var rule personalDiscountRule
		if err := tx.Table("lc_distribution_user_model_discount_rules").Where("merchant_id = ? AND user_id = ? AND catalog_model_id = ? AND effective_to IS NULL", merchantID, userID, input.CatalogModelID).Take(&rule).Error; err != nil {
			return err
		}
		if err := tx.Table("lc_distribution_user_model_discount_rules").Where("id = ?", rule.ID).Update("effective_to", time.Now()).Error; err != nil {
			return err
		}
		detail, _ := json.Marshal(map[string]any{"merchant_id": merchantID, "user_id": userID, "catalog_model_id": rule.CatalogModelID, "model_name": rule.ModelName, "before": rule.Rate, "after": nil, "rule_id": rule.ID})
		return tx.Table("lc_audit_logs").Create(map[string]any{"user_id": nil, "username": merchant.MerchantCode, "action": "disable", "resource": "personal_model_discount", "resource_id": fmt.Sprint(rule.ID), "detail": string(detail), "ip": c.ClientIP(), "user_agent": c.Request.UserAgent(), "created_at": time.Now().Unix()}).Error
	})
	if errors.Is(err, gorm.ErrRecordNotFound) {
		partnerError(c, http.StatusNotFound, "规则不存在")
		return
	}
	if err != nil {
		partnerError(c, http.StatusInternalServerError, "停用模型折扣失败")
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true})
}
