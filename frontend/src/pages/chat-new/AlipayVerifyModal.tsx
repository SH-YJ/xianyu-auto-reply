/**
 * 在线聊天工作台 - 支付宝核身弹窗
 *
 * 同意退款需支付密码核身时，把支付宝验证页内嵌 iframe 展示（该页未限制嵌套，响应头无
 * X-Frame-Options 且 Cookie 带 samesite=none; partitioned），用户在弹窗内完成核身后继续退款。
 */
import { Loader2, ShieldCheck, X } from 'lucide-react'

interface AlipayVerifyModalProps {
  /** 弹窗是否打开 */
  open: boolean
  /** 支付宝核身页地址（verifyId 即当前 token） */
  verifyUrl: string
  /** 重试中（已点击继续退款，正在调同意接口） */
  retrying: boolean
  /** 关闭弹窗（放弃本次退款） */
  onClose: () => void
  /** 用户称已完成核身，用同一 token 重试同意退款 */
  onVerified: () => void
}

export function AlipayVerifyModal({ open, verifyUrl, retrying, onClose, onVerified }: AlipayVerifyModalProps) {
  if (!open) return null
  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50" onClick={retrying ? undefined : onClose}>
      <div
        className="flex w-[560px] max-w-[94vw] flex-col overflow-hidden rounded-2xl bg-white shadow-xl dark:bg-gray-800"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 头部 */}
        <div className="flex items-center justify-between border-b border-gray-200 px-4 py-3 dark:border-gray-700">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-blue-500" />
            <span className="text-sm font-medium text-gray-900 dark:text-gray-100">支付宝安全验证</span>
          </div>
          <button
            onClick={onClose}
            disabled={retrying}
            className="rounded p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-600 disabled:opacity-40 dark:hover:bg-gray-700"
            title="关闭"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        {/* 内嵌核身页：实测表单贴页面顶部渲染（账号/支付密码/下一步约占 250px），
            窗口高度收窄到 300px 即完整露出表单又不留大片空白；不能裁切（内容不居中会切到表单） */}
        <div className="h-[300px] overflow-hidden bg-white">
          <iframe
            src={verifyUrl}
            title="支付宝密码验证"
            className="h-full w-full border-0"
            allow="clipboard-write"
          />
        </div>
        {/* 底部操作 */}
        <div className="space-y-2 border-t border-gray-200 px-4 py-3 dark:border-gray-700">
          <p className="text-[11px] leading-relaxed text-gray-400 dark:text-gray-500">
            请在上方页面输入支付密码完成核身，通过后点击「已验证，继续退款」执行退款；若页面空白或异常，可改用浏览器新窗口打开。
          </p>
          <div className="flex gap-2.5">
            <button
              onClick={onClose}
              disabled={retrying}
              className="flex-1 rounded-full bg-gray-100 py-2 text-sm text-gray-600 hover:bg-gray-200 disabled:opacity-50 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600"
            >
              暂不退款
            </button>
            <button
              onClick={onVerified}
              disabled={retrying}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-full bg-blue-500 py-2 text-sm font-medium text-white hover:bg-blue-600 disabled:opacity-50"
            >
              {retrying && <Loader2 className="h-4 w-4 animate-spin" />}
              已验证，继续退款
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
