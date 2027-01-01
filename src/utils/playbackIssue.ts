import { isRequestTimeout } from '@common/requestTimeout'
import type { PauseReason } from '@common/playbackPause'
import type { ResolveFailureCode } from '@common/types/ipc'
export { pauseReasons, type PauseReason } from '@common/playbackPause'

/** 只展示已知事实。上游异常可能包含签名地址，不能直接放入界面或日志。 */
export class ResolveError extends Error {
  constructor(readonly code: ResolveFailureCode) {
    super(code)
  }
}

export function failureReason(err: unknown): PauseReason {
  if (err instanceof ResolveError) return err.code
  if (isRequestTimeout(err)) return 'TIMEOUT'
  const message = err instanceof Error ? err.message : ''
  if (message.includes('暂时搜不到结果')) return 'RATE_LIMIT'
  if (message.includes('AUTH_FAILED')) return 'AUTH_FAILED'
  if (/ERR_(INTERNET_DISCONNECTED|NETWORK_CHANGED|CONNECTION|TIMED_OUT)|网络请求失败/.test(message)) return 'NETWORK'
  return 'RESOLVE_FAILED'
}

export const canContinue = (reason: PauseReason): boolean =>
  reason === 'DEVICE' || reason === 'TIMER' || reason === 'AB_END' || reason === 'EXTERNAL'
