// 执行策略解析：决定一次调用允许哪些 costClass
// 纯函数，无 I/O。原首批仅实现 passthrough 和 zeroOnly；20261221 新增 giftOnly / cappedPaid。
// 设计依据：inventory-20261218.md V2-B / V3-01

export const POLICY_SCHEMA = 'siyi.model-policy/v1'

/**
 * 解析策略输入，返回标准化策略对象。
 * @param {object} input - { mode?, allowPaid?, maxCostCny?, taskType? }
 *   mode:
 *     passthrough 人工聊天：不过滤
 *     zeroOnly    自动化默认：仅已确认零扣费
 *     giftOnly    允许赠送积分（gift），禁止现金/自动续费（paid）
 *     cappedPaid  明确付费并设上限（maxCostCny，元）；0/缺省 → 不放行付费
 * @returns {{ ok: boolean, policy?: object, error?: string }}
 */
export function resolvePolicy(input = {}) {
  const mode = input.mode || (input.isAutomation ? 'zeroOnly' : 'passthrough')

  switch (mode) {
    case 'passthrough':
      return {
        ok: true,
        policy: { mode: 'passthrough', allowedCostClasses: null, version: 1 },
      }

    case 'zeroOnly':
      return {
        ok: true,
        policy: { mode: 'zeroOnly', allowedCostClasses: ['zero'], version: 1 },
      }

    case 'giftOnly':
      // V2 B：允许消耗赠送积分但禁止现金/自动续费 → zero + gift，不含 paid
      return {
        ok: true,
        policy: { mode: 'giftOnly', allowedCostClasses: ['zero', 'gift'], version: 1 },
      }

    case 'cappedPaid': {
      // V2 B：明确付费并设上限。maxCostCny <= 0 时不允许 paid（等价 zeroOnly）
      const cap = Number(input.maxCostCny || 0)
      if (!Number.isFinite(cap) || cap < 0) {
        return { ok: false, error: 'INVALID_MAX_COST: ' + input.maxCostCny }
      }
      const allowed = cap > 0 ? ['zero', 'gift', 'paid'] : ['zero']
      return {
        ok: true,
        policy: { mode: 'cappedPaid', allowedCostClasses: allowed, maxCostCny: cap, version: 1 },
      }
    }

    case 'giftFirst':
    case 'cheapFirst':
    case 'capabilityFirst':
    case 'manual':
      return {
        ok: false,
        error: 'UNSUPPORTED_POLICY: ' + mode + ' (支持 passthrough/zeroOnly/giftOnly/cappedPaid)',
      }

    default:
      return { ok: false, error: 'UNKNOWN_POLICY_MODE: ' + mode }
  }
}
