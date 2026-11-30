import type { TablePaginationConfig } from 'antd/es/table/interface';

/** 与账单等需「每页条数」选择器页面共用的可选列表 */
export const DEFAULT_PAGE_SIZE_OPTIONS = ['10', '20', '50', '100'] as const;

/** 列表分页默认每页条数：取可选列表中的最小值，与各页 `useState` 初始值保持一致 */
export const DEFAULT_TABLE_PAGE_SIZE = Number(DEFAULT_PAGE_SIZE_OPTIONS[0]);

/**
 * 服务端分页：完整分页条 + 每页条数可选。
 * `onChange` 第二参数为新的 pageSize（可能 undefined 表示仅翻页）。
 *
 * 与 web-user / 主站 web-admin 的同名函数保持一致，改动要三处同步。
 */
export function controlledListPagination(
  params: {
    current: number;
    pageSize: number;
    total: number;
    onChange: (page: number, pageSize?: number) => void;
    showSizeChanger?: boolean;
    pageSizeOptions?: string[];
    showTotal?: TablePaginationConfig['showTotal'];
    hideOnSinglePage?: boolean;
  },
): TablePaginationConfig {
  const {
    current,
    pageSize,
    total,
    onChange,
    showSizeChanger = true,
    pageSizeOptions,
    showTotal,
    hideOnSinglePage,
  } = params;

  const sizeOpts = pageSizeOptions ?? [...DEFAULT_PAGE_SIZE_OPTIONS];

  return {
    current,
    pageSize,
    total,
    onChange: (page, size) => onChange(page, size),
    showSizeChanger,
    pageSizeOptions: showSizeChanger ? sizeOpts : undefined,
    ...(showTotal !== undefined ? { showTotal } : {}),
    hideOnSinglePage,
  };
}
