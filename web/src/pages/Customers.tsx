import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Button,
  Input,
  Modal,
  Segmented,
  Select,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import type { TableColumnsType } from 'antd';
import dayjs from 'dayjs';
import {
  ReloadOutlined,
  SearchOutlined,
} from '@ant-design/icons';
import { AppEmpty, AppPageHeader, AsyncTableCard, PageStack, dealerApi, formatNumber, formatQuotaAsMoney, formatTime, notifyApiError } from '@lynx/shared';
import type { Customer, CustomerSortKey } from '@lynx/shared';
import { useDealerAuth } from '../auth';
import { controlledListPagination } from '../utils/tablePagination';

const { Text } = Typography;

/*
 * 页面内部的 'asc' | 'desc' 与 antd 的 sortOrder 之间要显式转换。
 *
 * 两个类型值恰好同形，但语义不同：页面 state 里 undefined 表示「没排序」，
 * antd 需要的是 null。直接透传 undefined 会让受控列在取消排序后箭头残留。
 */
function toAntdOrder(order: 'asc' | 'desc' | undefined): 'ascend' | 'descend' | null {
  if (order === 'asc') return 'ascend';
  if (order === 'desc') return 'descend';
  return null;
}

export default function Customers() {
  const { profile } = useDealerAuth();
  const hasPool = profile?.id !== 1;
  const [rows, setRows] = useState<Customer[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [keyword, setKeyword] = useState('');
  const [poolQuota, setPoolQuota] = useState<number | null>(null);
  const [allocationTarget, setAllocationTarget] = useState<Customer | null>(null);
  const [discountTarget, setDiscountTarget] = useState<Customer | null>(null);
  const [discountData, setDiscountData] = useState<dealerApi.PersonalModelDiscounts | null>(null);
  const [discountLoading, setDiscountLoading] = useState(false);
  const [discountModel, setDiscountModel] = useState<number | undefined>();
  const [discountPercent, setDiscountPercent] = useState('100');
  const [discountNote, setDiscountNote] = useState('');
  const [customerBalance, setCustomerBalance] = useState<number | null>(null);
  const [allocationAmount, setAllocationAmount] = useState('');
  const [allocationRemark, setAllocationRemark] = useState('');
  const [allocationOperationID, setAllocationOperationID] = useState('');
  const [allocationSaving, setAllocationSaving] = useState(false);
  /*
   * 总池流水弹窗。
   *
   * 用 boolean 而不是参照实现里的 `ledgerTarget` 对象：那个弹窗是「某一行的
   * 商户」，需要带 merchant 进去；这里弹的是当前登录商户自己的池子，
   * 主体就是 profile，没有第二个人可选。多存一个对象反而是冗余状态。
   *
   * ledgerPageSize 必须独立成 state：分页条上的「每页条数」选择器要能改它，
   * 只写死 pageSize=20 就没有选择器（旧版正是如此，showSizeChanger: false）。
   */
  const [ledgerOpen, setLedgerOpen] = useState(false);
  const [ledgerPage, setLedgerPage] = useState(1);
  const [ledgerPageSize, setLedgerPageSize] = useState(10);
  const [ledgerItems, setLedgerItems] = useState<dealerApi.QuotaTransaction[]>([]);
  const [ledgerTotal, setLedgerTotal] = useState(0);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  /*
   * 状态筛选：0=全部，1=启用，2=禁用。
   *
   * 服务端筛选（后端 GET /users 现在接受 status）。曾经的 bug 是前端发不出
   * 这个参数，只能在本页 10 条里过滤，而 total 是全量 —— 表格 2 条、
   * 标题写「共 137 个」，两个数字互相矛盾。现在 Where 加在 Count 之前，
   * 两边的数字天然一致。
   */
  const [status, setStatus] = useState<0 | 1 | 2>(0);
  /*
   * ★ 排序状态必须由页面持有，并传给后端。
   *
   * 修复前这里是三列带比较函数的 sorter：
   *   sorter: (a, b) => (a.used_quota ?? 0) - (b.used_quota ?? 0)
   * antd 只会拿这个函数排 dataSource，而 dataSource 是已经分页的 10 条，
   * 于是「排序」实际是在当前页内部重排一遍。翻到第 2 页又是新一批数据各自排，
   * 全站消耗最高的客户可能在第 8 页，用户永远排不出来。
   *
   * 更糟的是那些「—」：`?? 0` 把没有数据的行当成消耗 0，
   * 升序时它们混在「真的花了 0」里，看起来像一组真实的最低消耗。
   *
   * 现在改成受控排序：点击表头只改这里的 state，触发重新请求，
   * ORDER BY 在服务端作用在全量结果集上，再由 LIMIT/OFFSET 切页。
   */
  const [sortField, setSortField] = useState<CustomerSortKey | undefined>(undefined);
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc' | undefined>(undefined);
  /*
   * usageRange / usageTruncated 已随页面顶部那条说明 Alert 一起移除。
   *
   * 它们只服务于那段说明文案（「消耗数据区间 X ~ Y，为净消耗」以及
   * 「活跃客户超过 100 名，仅前 100 名能匹配到消耗数据」），文案删掉后
   * 两个 state 就没有消费方了，留着只是每次 load 白 setState 一次。
   *
   * 需要注意的是：usage_truncated 原本是**唯一**告知「部分客户匹配不到
   * 消耗数据」的地方。现在表格里那些「—」只靠单元格 Tooltip
   * （「账单接口未返回该客户数据」）解释，用户无法区分「这个客户真没消耗」
   * 和「他被 100 名截断挤掉了」。若以后要恢复提示，数据源还在
   * fetchCustomers 返回的 res.start_date / res.end_date / res.usage_truncated。
   */

  /*
   * 新建客户 / 调额度 / 重置密码 / 启停 —— 四组状态与处理函数已整体移除。
   *
   * 后端这四个写接口一个都没有（endpoints.ts 里 customerCreate /
   * customerQuota / customerResetPassword / customerStatus 全是 null）。
   * 留着状态和 handler 会变成没人调用的死代码，反而让人误以为功能还在。
   *
   * 后端补上接口后需要恢复的东西（都在 git 历史里）：
   *   · 状态：createOpen/creating/form、quotaTarget/quotaMode/quotaAmount/
   *     quotaSaving、pwdTarget/newPwd/pwdSaving
   *   · handler：handleCreate / handleQuota / handleResetPwd / handleToggle
   *   · JSX：「操作」列、新建客户 Drawer、调额度 Modal、重置密码 Modal
   */

  const load = useCallback(async () => {
    setLoading(true);
    try {
      /*
       * withUsage: true —— 老后端没下发用量字段时补一次 billing 合并。
       * 新后端已经把用量聚合进 /users 的返回里，这个开关会走空（见 fetchCustomers）。
       */
      const res = await dealerApi.fetchCustomers({
        page,
        page_size: pageSize,
        keyword,
        status,
        withUsage: true,
        sort: sortField,
        order: sortOrder,
      });
      setRows(res.items);
      setTotal(res.total);
      // 不要在这里重新加 setUsageRange / setUsageTruncated，对应的 ui 已移除，原因见文件上方注释
    } catch (err) {
      notifyApiError(err, '客户列表加载失败');
    } finally {
      setLoading(false);
    }
  }, [page, pageSize, keyword, status, sortField, sortOrder]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadPool = useCallback(async () => {
    if (!hasPool) return;
    try { setPoolQuota((await dealerApi.fetchQuotaPool()).available_quota); }
    catch (err) { notifyApiError(err, '总池余额加载失败'); }
  }, [hasPool]);

  useEffect(() => { void loadPool(); }, [loadPool]);

  /*
   * 流水请求的依赖必须三个都在：[ledgerOpen, ledgerPage, ledgerPageSize]。
   *
   * 漏 ledgerPageSize 的后果是选择器点了没反应 —— 页码 state 变了但请求
   * 还是旧条数；漏 ledgerPage 就是翻页不动。两者都不报错，只是数字对不上。
   */
  useEffect(() => {
    if (!ledgerOpen) return;
    let active = true;
    setLedgerLoading(true);
    dealerApi.fetchQuotaTransactions(ledgerPage, ledgerPageSize).then((result) => {
      if (active) { setLedgerItems(result.items); setLedgerTotal(result.total); }
    }).catch((err) => { if (active) notifyApiError(err, '总池流水加载失败'); })
      .finally(() => { if (active) setLedgerLoading(false); });
    return () => { active = false; };
  }, [ledgerOpen, ledgerPage, ledgerPageSize]);

  const showAllocation = (customer: Customer) => {
    setAllocationTarget(customer);
    setCustomerBalance(null);
    dealerApi.fetchCustomerBalance(customer.id).then(setCustomerBalance).catch((err) => notifyApiError(err, '用户余额加载失败'));
    setAllocationAmount('');
    setAllocationRemark('');
    setAllocationOperationID(crypto.randomUUID());
  };

  const submitAllocation = async () => {
    if (!allocationTarget) return;
    const amount = allocationAmount.trim();
    if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(amount)) { notifyApiError(new Error('请输入最多两位小数的人民币金额')); return; }
    const [yuan, fraction = ''] = amount.split('.');
    const quota = BigInt(yuan) * 500000n + BigInt(fraction.padEnd(2, '0')) * 5000n;
    if (quota <= 0n || quota > BigInt(Number.MAX_SAFE_INTEGER)) { notifyApiError(new Error('划拨金额超出范围')); return; }
    if (!allocationRemark.trim()) { notifyApiError(new Error('请填写划拨原因')); return; }
    setAllocationSaving(true);
    try {
      const transaction = await dealerApi.allocateCustomer(allocationTarget.id, { operation_id: allocationOperationID, amount_quota: Number(quota), remark: allocationRemark.trim() });
      setAllocationTarget(null);
      await Promise.all([load(), loadPool()]);
      setLedgerPage(1);
      Modal.success({ title: '划拨成功', content: `交易号：${transaction.operation_id}；用户余额 ${formatQuotaAsMoney(transaction.user_balance_before, 4)} → ${formatQuotaAsMoney(transaction.user_balance_after, 4)}；商户池余额 ${formatQuotaAsMoney(transaction.merchant_balance_before, 4)} → ${formatQuotaAsMoney(transaction.merchant_balance_after, 4)}` });
    } catch (err) { notifyApiError(err, '划拨失败，请使用原交易号重试'); }
    finally { setAllocationSaving(false); }
  };

  const showDiscounts = async (customer: Customer) => {
    setDiscountLoading(true);
    try {
      const data = await dealerApi.fetchPersonalModelDiscounts(customer.id);
      setDiscountTarget(customer);
      setDiscountData(data);
      setDiscountModel(undefined);
      setDiscountPercent('100');
      setDiscountNote('');
    } catch (err) { notifyApiError(err, '读取个人模型折扣失败'); }
    finally { setDiscountLoading(false); }
  };

  const saveDiscount = async () => {
    if (!discountTarget) return;
    const catalogModelId = discountModel;
    const percent = discountPercent.trim();
    if (!catalogModelId || !/^(?:0|[1-9]\d*)(?:\.\d{1,4})?$/.test(percent) || Number(percent) <= 0 || Number(percent) > 200) {
      notifyApiError(new Error('请选择模型并输入大于 0、不超过 200% 的比例（最多 4 位小数）'));
      return;
    }
    const allowedModel = discountData?.available_models.find((item) => item.catalog_model_id === catalogModelId);
    if (!allowedModel) { notifyApiError(new Error('请选择主站已授权的目录模型')); return; }
    const rate = (Number(percent) / 100).toFixed(6);
    if (Number(rate) < Number(allowedModel.min_rate)) {
      notifyApiError(new Error(`不得低于该模型的平台下限 ${Number(allowedModel.min_rate) * 100}%`));
      return;
    }
    const submit = async () => {
      setDiscountLoading(true);
      try {
        await dealerApi.setPersonalModelDiscount(discountTarget.id, { catalog_model_id: catalogModelId, rate, note: discountNote.trim() });
        setDiscountData(await dealerApi.fetchPersonalModelDiscounts(discountTarget.id));
        setDiscountModel(undefined);
        setDiscountNote('');
      } catch (err) { notifyApiError(err, '保存个人模型折扣失败'); }
      finally { setDiscountLoading(false); }
    };
    if (Number(percent) > 100) {
      Modal.confirm({ title: '确认高于原价计费', content: `该客户使用 ${allowedModel.model_name} 将按原价的 ${percent}% 扣费。`, onOk: submit });
    } else { await submit(); }
  };

  const disableDiscount = (rule: dealerApi.PersonalModelDiscount) => {
    if (!discountTarget) return;
    const userId = discountTarget.id;
    Modal.confirm({ title: `停用 ${rule.model_name} 折扣？`, onOk: async () => {
      setDiscountLoading(true);
      try {
        await dealerApi.disablePersonalModelDiscount(userId, rule.catalog_model_id);
        setDiscountData(await dealerApi.fetchPersonalModelDiscounts(userId));
      } catch (err) { notifyApiError(err, '停用个人模型折扣失败'); }
      finally { setDiscountLoading(false); }
    }});
  };

  const columns: TableColumnsType<Customer> = useMemo(
    () => [
      {
        title: '客户',
        dataIndex: 'display_name',
        width: 168,
        /*
         * 纯文本展示，不再做成跳转链接。
         *
         * 原来客户名是 <a onClick={() => navigate(`/customers/${row.id}`)}>，
         * 点击进「客户用量明细」页。那个页面已经撤掉入口，这里是它唯一的
         * 入口 —— 链接留着点进去就是空页。列表本身的信息够看，
         * 不需要再穿一层详情页。
         *
         * 用的是和原来 <a> 同号的 13px/600 字体，视觉上没有变化，
         * 只是不再有蓝色和手型光标，避免给人「还能点」的暗示。
         */
        render: (_, row) => (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <Text style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>
              {row.display_name}
            </Text>
            <Text style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>@{row.username}</Text>
          </div>
        ),
      },
      {
        title: '联系方式',
        dataIndex: 'email',
        width: 172,
        render: (_, row) => (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <Text style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{row.email || '-'}</Text>
            <Text style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{row.phone || '未绑定手机'}</Text>
          </div>
        ),
      },
      {
        title: '用户余额',
        dataIndex: 'balance_quota',
        key: 'balance_quota',
        width: 126,
        align: 'right',
        sorter: true,
        sortOrder: sortField === 'balance_quota' ? toAntdOrder(sortOrder) : null,
        render: (q: number | undefined) => q === undefined ? '—' : (
          <span style={{ fontSize: 13, fontVariantNumeric: 'tabular-nums' }}>{formatQuotaAsMoney(q, 4)}</span>
        ),
      },
      {
        /*
         * 「本月消耗」来自所选区间的计费日志净额；用户余额和历史消耗
         * 分别来自 users.quota、users.used_quota，三个数字口径不同。
         * 本月没有计费日志时显示「—」。
         *
         * ★ 「本月金额」那一列已删除（2026-11-26）。
         *
         * 它和这一列是同一个数：后端 used_amount_cny = used_quota / 500000，
         * 是一行恒等换算，没有税率、折扣或任何业务差异。而两列在界面上
         * 都渲染成「¥元」，连单位差都不存在 —— 实测每行两个数字完全相同
         * （如 123224333 额度 ↔ ¥246.4487），等于同一信息摆了两遍。
         *
         * 名字上「消耗」像用量、「金额」像费用，容易让人以为它们是
         * 「用量 / 扣费」两个维度，进而怀疑两个数为什么总相等。删掉一列
         * 比改标题更能消歧。
         *
         * 位数保持 4 位：2 位会把小额消耗全显示成 ¥0.00（见 format.ts 的推算）。
         */
        title: '本月消耗',
        dataIndex: 'used_quota',
        key: 'used_quota',
        width: 132,
        align: 'right',
        /*
         * sorter: true 表示「这一列可排，但排序由服务端做」。
         *
         * 不能写比较函数 —— 那会让 antd 只在当前页的 10 条里重排。
         * 受控的 sortOrder 让它跟着页面 state 走，onChange 里改 state 触发重新请求。
         */
        sorter: true,
        sortOrder: sortField === 'used_quota' ? toAntdOrder(sortOrder) : null,
        render: (q: number | undefined) =>
          q === undefined ? (
            /*
             * 后端已经把用量 JOIN 进列表返回，所以「—」现在只表示一件事：
             * 该客户本月一条计费日志都没有。不再有「被前 100 名截断」这层歧义
             * （那是旧版靠 billing 合并时的问题，见 dealer.ts 的兼容分支）。
             */
            <Tooltip title="该客户本月没有产生用量">
              <span style={{ fontSize: 13, color: 'var(--text-tertiary)' }}>—</span>
            </Tooltip>
          ) : (
            <span style={{ fontSize: 13, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
              {formatQuotaAsMoney(q, 4)}
            </span>
          ),
      },
      {
        title: '历史消耗总额',
        dataIndex: 'lifetime_used_quota',
        key: 'lifetime_used_quota',
        width: 140,
        align: 'right',
        sorter: true,
        sortOrder: sortField === 'lifetime_used_quota' ? toAntdOrder(sortOrder) : null,
        render: (q: number | undefined) => q === undefined ? '—' : (
          <span style={{ fontSize: 13, fontVariantNumeric: 'tabular-nums' }}>{formatQuotaAsMoney(q, 4)}</span>
        ),
      },
      {
        title: '请求数',
        dataIndex: 'request_count',
        key: 'request_count',
        width: 92,
        align: 'right',
        sorter: true,
        sortOrder: sortField === 'request_count' ? toAntdOrder(sortOrder) : null,
        render: (n: number | undefined) =>
          n === undefined ? (
            <span style={{ fontSize: 13, color: 'var(--text-tertiary)' }}>—</span>
          ) : (
            <span style={{ fontSize: 13, fontVariantNumeric: 'tabular-nums', color: 'var(--text-secondary)' }}>
              {formatNumber(n)}
            </span>
          ),
      },
      {
        title: '开户时间',
        dataIndex: 'created_at',
        key: 'created_at',
        width: 108,
        /*
         * 这列以前根本没给排序。现在后端支持了，且 created_time 本来就在
         * users 表里，是唯一不需要额外聚合的排序列 —— 顺手补上。
         */
        sorter: true,
        sortOrder: sortField === 'created_at' ? toAntdOrder(sortOrder) : null,
        render: (ts: number) =>
          ts ? (
            <Text style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{formatTime(ts, 'YYYY-MM-DD')}</Text>
          ) : (
            <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>—</span>
          ),
      },
      {
        title: '状态',
        dataIndex: 'status',
        width: 78,
        align: 'center',
        render: (s: 1 | 2) => (
          <Tag color={s === 1 ? 'success' : 'error'}>{s === 1 ? '正常' : '已禁用'}</Tag>
        ),
      },
      ...(hasPool ? [{ title: '操作', width: 190, render: (_: unknown, customer: Customer) => <><Button type="link" onClick={() => void showDiscounts(customer)}>模型折扣</Button>{customer.status === 1 && <Button type="link" onClick={() => showAllocation(customer)}>划拨额度</Button>}</> }] : []),
    ],
    /*
     * ★ sortField / sortOrder 必须在这里，否则排序箭头不会亮。
     *
     * 受控排序列的 sortOrder 是在 columns 里算出来的
     * （`sortField === 'used_quota' ? toAntdOrder(sortOrder) : null`），
     * 依赖数组漏了它们，useMemo 就永远返回首次计算的那份 columns，
     * 里面 sortOrder 恒为 null —— 点表头数据会重新请求，
     * 但界面上没有任何一列显示箭头，看起来像「排序没生效」。
     */
    [sortField, sortOrder, hasPool],
  );

  return (
    <PageStack gap={20}>
      <AppPageHeader
        title="我的客户"
        subtitle="管理你名下的终端客户账号与访问权限"
        actions={
          /*
           * 只剩「刷新」。「新建客户」按钮已撤 —— 后端没有 POST /users
           * （endpoints.ts 里 customerCreate 是 null），留着只能点出一个
           * 「接口尚未实现」的提示。抽屉代码保留，接上接口即可恢复。
           */
          <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
            刷新
          </Button>
        }
      />

      {hasPool && <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
        <Text>商户可划拨余额：<strong>{poolQuota === null ? '—' : formatQuotaAsMoney(poolQuota, 4)}</strong></Text>
        <Button size="small" onClick={() => void loadPool()}>刷新余额</Button>
        <Button size="small" onClick={() => { setLedgerPage(1); setLedgerOpen(true); }}>总池流水</Button>
      </div>}

      <AsyncTableCard<Customer>
        toolbar={
          <div className="lynx-toolbar">
            <Input
              allowClear
              prefix={<SearchOutlined style={{ color: 'var(--text-tertiary)' }} />}
              placeholder="搜索用户名 / 姓名 / 邮箱 / 手机"
              style={{ width: 260 }}
              value={keyword}
              onChange={(e) => {
                setKeyword(e.target.value);
                setPage(1);
              }}
            />
            <Segmented
              value={status}
              onChange={(v) => {
                setStatus(v as 0 | 1 | 2);
                setPage(1);
              }}
              options={[
                { label: '全部', value: 0 },
                { label: '正常', value: 1 },
                { label: '已禁用', value: 2 },
              ]}
            />
            <div className="lynx-toolbar__spacer" />
            <Text style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
              共 {formatNumber(total)} 个客户
            </Text>
          </div>
        }
        tableProps={{
          rowKey: 'id',
          columns,
          dataSource: rows,
          loading,
          size: 'middle',
          scroll: { x: 1330 },
          locale: { emptyText: <AppEmpty icon="👥" message="还没有客户" /> },
          /*
           * ★ 排序走这里，不是 columns 里的比较函数。
           *
           * 用户点表头 → 只更新 state → load 的依赖变化 → 带 sort/order 重新请求。
           *
           * 必须用 extra.action 区分「点表头」和「翻页」：
           * onChange 是分页和排序共用的回调，如果不加判断，
           * 已经排好序在第 3 页时点「下一页」也会被 setPage(1) 拽回第一页。
           * 只有 action === 'sort' 才重置页码 —— 排序规则变了，原页码已无意义
           * （比如本来在第 8 页，换成按消耗降序后第 8 页是另一批人）。
           *
           * antd 的三态循环是 升序 → 降序 → 取消。取消时 sorter.order 为 undefined，
           * 这里一并清空两个 state，回到后端默认的 id DESC。
           *
           * 分页由下面 pagination.onChange 自己处理，这里直接 return。
           */
          onChange: (_pagination, _filters, sorter, extra) => {
            if (extra.action !== 'sort') return;
            const s = Array.isArray(sorter) ? sorter[0] : sorter;
            if (!s?.order) {
              setSortField(undefined);
              setSortOrder(undefined);
            } else {
              setSortField(s.columnKey as CustomerSortKey);
              setSortOrder(s.order === 'ascend' ? 'asc' : 'desc');
            }
            setPage(1);
          },
          pagination: {
            current: page,
            pageSize,
            total,
            showSizeChanger: true,
            pageSizeOptions: [10, 20, 50],
            showTotal: (t) => `共 ${t} 条`,
            onChange: (p, ps) => {
              setPage(p);
              setPageSize(ps);
            },
          },
        }}
      />

      <Modal open={Boolean(discountTarget)} title={`个人模型折扣：${discountTarget?.display_name || ''}`} onCancel={() => setDiscountTarget(null)} footer={null} width={780}>
        <Text>仅能配置主站授权的目录模型，最高 200%；个人规则仅作用于个人钱包调用扣费。</Text>
        <div style={{ marginTop: 8 }}>当前模型最低计费比例：{discountData?.available_models.find((item) => item.catalog_model_id === discountModel) ? `${Number(discountData.available_models.find((item) => item.catalog_model_id === discountModel)!.min_rate) * 100}%` : '请选择模型'}</div>
        <div style={{ display: 'flex', gap: 8, margin: '16px 0', flexWrap: 'wrap' }}>
          <Select placeholder="选择目录模型" showSearch optionFilterProp="label" value={discountModel || undefined} onChange={setDiscountModel} style={{ width: 240 }} options={(discountData?.available_models ?? []).map((item) => ({ value: item.catalog_model_id, label: item.model_name }))} />
          <Input placeholder="计费比例" value={discountPercent} onChange={(event) => setDiscountPercent(event.target.value)} suffix="%" style={{ width: 150 }} />
          <Input placeholder="备注" value={discountNote} onChange={(event) => setDiscountNote(event.target.value)} style={{ width: 200 }} maxLength={500} />
          <Button type="primary" loading={discountLoading} onClick={() => void saveDiscount()}>保存</Button>
        </div>
        <Table rowKey="id" loading={discountLoading} dataSource={discountData?.items ?? []} pagination={false} columns={[
          { title: '模型', dataIndex: 'model_name' },
          { title: '计费比例', dataIndex: 'rate', render: (rate: string) => `${Number(rate) * 100}%` },
          { title: '备注', dataIndex: 'note' },
          { title: '操作', render: (_: unknown, rule: dealerApi.PersonalModelDiscount) => <Button type="link" danger onClick={() => disableDiscount(rule)}>停用</Button> },
        ]} />
      </Modal>
      <Modal open={Boolean(allocationTarget)} title={`向 ${allocationTarget?.display_name || ''} 划拨额度`} onCancel={() => setAllocationTarget(null)} onOk={() => void submitAllocation()} confirmLoading={allocationSaving} okText="确认划拨" destroyOnClose>
        <p>从商户总池扣除后，额度直接进入用户个人钱包。当前池余额：{poolQuota === null ? '—' : formatQuotaAsMoney(poolQuota, 4)}；用户余额：{customerBalance === null ? '—' : formatQuotaAsMoney(customerBalance, 4)}</p>
        <Input value={allocationAmount} maxLength={18} onChange={(e) => setAllocationAmount(e.target.value)} placeholder="人民币金额，例如 100.00" style={{ marginBottom: 12 }} />
        <Input.TextArea value={allocationRemark} onChange={(e) => setAllocationRemark(e.target.value)} maxLength={500} rows={3} placeholder="划拨原因（必填）" />
      </Modal>
      <Modal
        open={ledgerOpen}
        title={`总池流水：${profile?.display_name || ''}`}
        onCancel={() => setLedgerOpen(false)}
        footer={null}
        maskClosable={false}
        width="min(1500px, calc(100vw - 32px))"
        style={{ maxWidth: 'calc(100vw - 32px)' }}
        styles={{ body: { paddingTop: 12, maxHeight: 'calc(100vh - 200px)', overflowY: 'auto' } }}
      >
        <Table<dealerApi.QuotaTransaction>
          rowKey="id"
          loading={ledgerLoading}
          dataSource={ledgerItems}
          size="small"
          tableLayout="fixed"
          scroll={{ x: 1400 }}
          pagination={controlledListPagination({
            current: ledgerPage,
            pageSize: ledgerPageSize,
            total: ledgerTotal,
            onChange: (nextPage, nextSize) => {
              if (nextSize && nextSize !== ledgerPageSize) {
                setLedgerPageSize(nextSize);
                setLedgerPage(1);
                return;
              }
              setLedgerPage(nextPage);
            },
          })}
          columns={[
            {
              title: '用户名（ID）',
              dataIndex: 'user_id',
              width: 170,
              ellipsis: true,
              render: (_: number | null, row: dealerApi.QuotaTransaction) => {
                if (row.user_id === null) return <span style={{ whiteSpace: 'nowrap' }}>—</span>;
                const label = row.username ? `${row.username}（#${row.user_id}）` : `#${row.user_id}`;
                return <span style={{ whiteSpace: 'nowrap' }} title={label}>{label}</span>;
              },
            },
            {
              title: '类型',
              dataIndex: 'kind',
              width: 60,
              align: 'center',
              render: (v: dealerApi.QuotaTransaction['kind']) => (
                <span style={{ whiteSpace: 'nowrap' }}>{v === 'funding_add' ? '入池' : v === 'funding_deduct' ? '调减' : '划拨'}</span>
              ),
            },
            { title: '金额', dataIndex: 'amount_quota', width: 104, render: (v: number) => <span style={{ whiteSpace: 'nowrap' }}>{formatQuotaAsMoney(v, 4)}</span> },
            { title: '池余额（前）', dataIndex: 'merchant_balance_before', width: 116, render: (v: number) => <span style={{ whiteSpace: 'nowrap' }}>{formatQuotaAsMoney(v, 4)}</span> },
            { title: '池余额（后）', dataIndex: 'merchant_balance_after', width: 116, render: (v: number) => <span style={{ whiteSpace: 'nowrap' }}>{formatQuotaAsMoney(v, 4)}</span> },
            { title: '用户余额（前）', dataIndex: 'user_balance_before', width: 124, render: (v: number | null) => <span style={{ whiteSpace: 'nowrap' }}>{v === null ? '—' : formatQuotaAsMoney(v, 4)}</span> },
            { title: '用户余额（后）', dataIndex: 'user_balance_after', width: 124, render: (v: number | null) => <span style={{ whiteSpace: 'nowrap' }}>{v === null ? '—' : formatQuotaAsMoney(v, 4)}</span> },
            { title: '备注', dataIndex: 'remark', ellipsis: true, render: (v: string) => <span style={{ whiteSpace: 'nowrap' }} title={v || undefined}>{v || '—'}</span> },
            {
              title: '交易号',
              dataIndex: 'operation_id',
              ellipsis: true,
              render: (v: string) => (
                <span style={{ whiteSpace: 'nowrap', fontFamily: 'monospace', fontSize: 12 }} title={v || undefined}>{v || '—'}</span>
              ),
            },
            {
              title: '时间',
              dataIndex: 'created_at',
              width: 152,
              render: (v: string) => <span style={{ whiteSpace: 'nowrap' }}>{v ? dayjs(v).format('YYYY-MM-DD HH:mm:ss') : '—'}</span>,
            },
          ]}
        />
      </Modal>

      {/*
       * 新建客户抽屉、调额度弹窗、重置密码弹窗 —— 三块全部移除。
       *
       * 后端对这些写操作一个接口都没实现（endpoints.ts 里 customerCreate /
       * customerQuota / customerResetPassword / customerStatus 均为 null）。
       * 原来的做法是保留完整表单、在里面放一条「该功能待后端支持」的黄色警告，
       * 提交时才抛「接口尚未实现」—— 让用户先把表单填完再告诉他不能用，
       * 这是最差的一种「未实现」。
       *
       * 处理函数（handleCreate / handleQuota / handleResetPwd）和状态
       * （createOpen / quotaTarget / pwdTarget 等）都还在，后端补上接口后
       * 把这三块 JSX 贴回来即可，不用重写逻辑。
       */}
    </PageStack>
  );
}
