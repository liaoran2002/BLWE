/** 单次 HTTP（含读响应体）和前台 IPC 的上限。一次 IPC 可能需多次 HTTP。 */
export const HTTP_TIMEOUT_MS = 12_000
export const IPC_TIMEOUT_MS = 25_000
const MESSAGE = '网络请求超时，请稍后重试'

export const isRequestTimeout = (error: unknown): boolean =>
  error instanceof Error && error.message.includes(MESSAGE)

/** 即使底层不支持中断（如 IPC），也要释放等待者并消费迟到的结果或异常。 */
export async function withRequestTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  ms: number,
  parent?: AbortSignal,
): Promise<T> {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  const { signal } = controller
  parent?.throwIfAborted()
  parent?.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => controller.abort(new Error(MESSAGE)), ms)
  try {
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    return await Promise.race([work(signal), aborted])
  } finally {
    clearTimeout(timer)
    parent?.removeEventListener('abort', cancel)
  }
}
