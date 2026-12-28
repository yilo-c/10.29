// 调度上下文识别与隔离
// 纯函数 + 内存状态管理，无 I/O。
// 设计依据：inventory-20261218.md V2-C / V3-02
//
// 核心原则：
// 1. 只信宿主 source.kind === 'schedule'，不匹配提示词文本
// 2. 按 agent 实例隔离，turn/step 区分请求
// 3. 工具续步继承本轮约束；结束/取消/异常清除
// 4. 人工混入时阻塞受控调用，不丢消息

export const CONTEXT_SCHEMA = 'siyi.automation-context/v1'

/**
 * 从 pre-step 的 messages 中识别调度来源。
 * @param {Array} messages - [{ source?: { kind: string }, content?: ... }]
 * @returns {{ isSchedule: boolean, scheduleMessages: Array, humanMessages: Array, mixed: boolean }}
 */
export function classifyMessages(messages = []) {
  const scheduleMessages = []
  const humanMessages = []

  for (const msg of messages) {
    if (msg && msg.source && msg.source.kind === 'schedule') {
      scheduleMessages.push(msg)
    } else {
      humanMessages.push(msg)
    }
  }

  return {
    isSchedule: scheduleMessages.length > 0 && humanMessages.length === 0,
    scheduleMessages,
    humanMessages,
    mixed: scheduleMessages.length > 0 && humanMessages.length > 0,
  }
}

/**
 * 创建 per-agent 的调度上下文管理器。
 * 每个 agent 实例独立维护 turn/step 状态。
 */
export function createContextManager() {
  // agentId → { active: boolean, turn: number, step: number, policy: object|null, scheduleIds: Set }
  const states = new Map()

  /**
   * pre-step 阶段调用：识别并建立/继承上下文。
   * @param {string} agentId
   * @param {number} turn
   * @param {number} step
   * @param {Array} messages
   * @param {object|null} policy - 选模策略（由外部传入）
   * @returns {{ action: 'enter'|'inherit'|'block'|'passthrough', reason?: string }}
   */
  function onPreStep(agentId, turn, step, messages, policy = null) {
    const classification = classifyMessages(messages)
    const existing = states.get(agentId)

    // 混合消息：阻塞受控调用
    if (classification.mixed) {
      return { action: 'block', reason: 'MIXED_MESSAGES: schedule + human in same batch' }
    }

    // 纯调度消息：建立新上下文
    if (classification.isSchedule) {
      states.set(agentId, {
        active: true,
        turn,
        step,
        policy,
        scheduleIds: new Set(),
      })
      return { action: 'enter' }
    }

    // 纯人工消息
    if (existing && existing.active) {
      // 上一轮调度还在活跃 → 人工插话，阻塞
      return { action: 'block', reason: 'HUMAN_INTERRUPT_DURING_SCHEDULE' }
    }
    return { action: 'passthrough' }
  }

  /**
   * request 阶段调用：获取当前约束。
   * 工具续步（同 turn 不同 step）继承约束。
   * @param {string} agentId
   * @param {number} turn
   * @param {number} step
   * @returns {{ constrained: boolean, policy: object|null }}
   */
  function onRequest(agentId, turn, step) {
    const state = states.get(agentId)
    if (!state || !state.active) {
      return { constrained: false, policy: null }
    }
    // 同 turn 的后续 step → 继承
    if (state.turn === turn) {
      return { constrained: true, policy: state.policy }
    }
    // 不同 turn → 旧上下文已过期，清除
    states.delete(agentId)
    return { constrained: false, policy: null }
  }

  /**
   * 轮次结束/取消/异常时清除。
   */
  function onTurnEnd(agentId) {
    states.delete(agentId)
  }

  /**
   * 查询当前状态（调试用）。
   */
  function getState(agentId) {
    return states.get(agentId) || null
  }

  /**
   * 清除所有状态（测试用）。
   */
  function reset() {
    states.clear()
  }

  return { onPreStep, onRequest, onTurnEnd, getState, reset }
}
