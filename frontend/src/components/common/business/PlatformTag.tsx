/**
 * 券码平台标签组件
 *
 * 平台数据库存简写（mt/dp/dy），本组件统一展示中文名与品牌代表色：
 * - mt（美团）：官方黄底深棕字
 * - dp（大众点评）：点评橙底白字
 * - dy（抖音）：黑底白字
 * 其他平台回落灰色标签。
 */
import { Tag } from '@/components/common/display/Tag'
import { getGroupBuyPlatformLabel } from '@/constants/enums'
import { cn } from '@/utils/cn'

const PLATFORM_TAG_CLASS: Record<string, string> = {
  mt: '!bg-[#FFE17D] !text-[#5A3D00] dark:!bg-[#FFD100]/25 dark:!text-[#FFD100]',
  dp: '!bg-[#FF6633] !text-white dark:!bg-[#FF6633]/25 dark:!text-[#FF8A5B]',
  dy: '!bg-[#161823] !text-white dark:!bg-[#161823] dark:!text-white !border dark:!border-[#25F4EE]/40 !border-[#25F4EE]/50',
}

interface PlatformTagProps {
  platform: string
  className?: string
  title?: string
}

export function PlatformTag({ platform, className, title }: PlatformTagProps) {
  const code = (platform || '').trim()
  if (!code) return null
  const label = getGroupBuyPlatformLabel(code)
  const colorClass = PLATFORM_TAG_CLASS[code] || 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300'
  return (
    <Tag color={colorClass} className={cn('whitespace-nowrap', className)} title={title || label}>
      {label}
    </Tag>
  )
}

export default PlatformTag
