import { Loader2 } from 'lucide-react'
import { cn } from '@/utils/cn'

interface LoadingProps {
  size?: 'sm' | 'md' | 'lg'
  fullScreen?: boolean
  text?: string
}

const sizes = {
  sm: 'w-4 h-4',
  md: 'w-8 h-8',
  lg: 'w-12 h-12',
}

export function Loading({ size = 'md', fullScreen = false, text }: LoadingProps) {
  const content = (
    <div className="flex flex-col items-center justify-center gap-3">
      {/* Tailwind 自带的 animate-spin 与原 framer-motion 无限旋转等价（1s 线性） */}
      <Loader2 className={cn('text-blue-500 animate-spin', sizes[size])} />
      {text && (
        <p className="text-sm text-slate-500 dark:text-slate-400 font-medium">{text}</p>
      )}
    </div>
  )

  if (fullScreen) {
    return (
      <div className="fixed inset-0 bg-white/80 dark:bg-slate-900/80 backdrop-blur-sm z-50 flex items-center justify-center">
        {content}
      </div>
    )
  }

  return content
}

export function PageLoading({ className }: { className?: string }) {
  return (
    <div className={cn('flex items-center justify-center min-h-[400px]', className)}>
      <Loading size="lg" text="加载中..." />
    </div>
  )
}

export function ButtonLoading() {
  // 按钮内的转圈跟随按钮文字颜色（主按钮上为白色），与 Button 的 loading 一致
  return <Loader2 className="h-4 w-4 animate-spin" />
}
