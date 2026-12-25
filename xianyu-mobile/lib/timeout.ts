/**
 * 带超时的 Promise 竞速工具。
 *
 * 与裸 Promise.race 不同：超时后清理定时器，且超时错误信息可控。
 * 底层请求不会被 cancel（fetch 无通用 cancel），仅保证 UI 侧按时收到反馈。
 */
export class TimeoutError extends Error {
  constructor(message = '操作超时') {
    super(message);
    this.name = 'TimeoutError';
  }
}

export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message?: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new TimeoutError(message));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** 是否为 withTimeout 抛出的超时错误（兼容旧字符串标记 'TIMEOUT_15S'） */
export function isTimeoutError(e: unknown): boolean {
  return e instanceof TimeoutError || (e as Error)?.message === 'TIMEOUT_15S';
}

/** 是否为传输层失败：没拿到服务端响应（断连、被重置、超时），而不是服务端返回了错误 */
export function isTransportError(e: unknown): boolean {
  return isTimeoutError(e) || e instanceof TypeError;
}

/**
 * 传输层失败时自动换连接重试一次，带超时保护。
 *
 * 移动网络下可能复用到一条已被中间设备悄悄丢弃的 keep-alive 连接：GET 会被系统自动重发，
 * POST 不会——Safari 直接报 “Load failed”，表现为「前面的请求都正常，提交时失败」。
 * 只用于可重复提交的接口；超时同样不 cancel 底层请求。
 */
export async function withTransportRetry<T>(
  promise: () => Promise<T>,
  ms: number,
  timeoutMessage?: string,
): Promise<T> {
  try {
    return await withTimeout(promise(), ms, timeoutMessage);
  } catch (e) {
    if (!isTransportError(e)) throw e;
  }
  return withTimeout(promise(), ms, timeoutMessage);
}
