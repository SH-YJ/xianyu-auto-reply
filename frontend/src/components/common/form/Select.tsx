import { useState, useRef, useEffect, useLayoutEffect, useCallback } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { createPortal } from 'react-dom'
import { ChevronDown, Check, Plus, Search, X } from 'lucide-react'
import { cn } from '@/utils/cn'

// 下拉面板渲染到 body，避免被父级 overflow 容器裁剪
const MENU_MAX_HEIGHT = 240
const VIEWPORT_PADDING = 8
const MENU_GAP = 4

/** 向上找最近的可滚动祖先（如弹窗的 .modal-body），用于把面板限制在可视区内 */
function getScrollParent(element: HTMLElement | null): HTMLElement | null {
  let node = element?.parentElement ?? null
  while (node && node !== document.body && node !== document.documentElement) {
    const style = window.getComputedStyle(node)
    if (/(auto|scroll|overlay)/.test(style.overflowY) && node.scrollHeight > node.clientHeight) {
      return node
    }
    node = node.parentElement
  }
  return null
}

export interface SelectOption {
  value: string
  label: string
  disabled?: boolean
  key?: string  // 自定义 key，用于 React 列表渲染
}

interface BaseSelectProps {
  options: SelectOption[]
  placeholder?: string
  disabled?: boolean
  className?: string
  /** 允许在选项之外输入新值（下拉底部出现「新建」入口） */
  allowCreate?: boolean
  /** 新建入口的提示文案，默认「新建」 */
  createLabel?: string
  /** 校验错误态（红框，与 Ant Form 一致） */
  status?: 'error'
  /** 显示清空按钮（单选、多选均默认开启；有选中值时显示在右侧） */
  allowClear?: boolean
  /** 可输入搜索：输入框直接嵌在选择框内，按 label/value 过滤（Ant 的 showSearch） */
  showSearch?: boolean
  /** 自定义搜索匹配规则，默认 label/value 不区分大小写包含 */
  filterOption?: (inputValue: string, option: SelectOption) => boolean
  /** 搜索占位文案，默认使用 placeholder */
  searchPlaceholder?: string
}

interface SingleSelectProps extends BaseSelectProps {
  mode?: 'single'
  value: string
  onChange: (value: string) => void
}

interface MultipleSelectProps extends BaseSelectProps {
  mode: 'multiple'
  /** 已选中的值列表 */
  value: string[]
  /** 勾选/取消勾选时回调，返回新的选中值列表 */
  onChange: (value: string[]) => void
}

export type SelectProps = SingleSelectProps | MultipleSelectProps

/**
 * 下拉选择（API 参照 Ant Design Select）
 *
 * 单选：`<Select value={value} onChange={setValue} options={options} />`
 * 多选：`<Select mode="multiple" value={values} onChange={setValues} options={options} />`
 * 搜索：加 `showSearch`，输入框嵌在选择框内，输入即过滤选项（Ant 的 showSearch 效果）。
 *
 * 多选时已选项以标签形式展示（每个标签带 × 可单独移除），右侧提供清空按钮；
 * 面板点击选项后保持展开，方便连续选择。
 */
export function Select(props: SelectProps) {
  const {
    options,
    placeholder = '请选择',
    disabled = false,
    className,
    allowCreate = false,
    createLabel = '新建',
    status,
    showSearch = false,
    filterOption,
    searchPlaceholder,
  } = props
  const multiple = props.mode === 'multiple'
  // 空字符串 '' 通常是「未选中」，但若调用方在 options 中显式提供了 value: '' 的选项（如「不限」「最新」），则视为真实可选值
  const emptyValueOption = options.find((opt) => opt.value === '')
  const values: string[] = multiple
    ? (props.value as string[])
    : props.value !== undefined && props.value !== null && (props.value !== '' || emptyValueOption)
      ? [props.value]
      : []
  const allowClear = props.allowClear ?? true
  // 搜索/可创建时输入框嵌在选择框里；否则纯下拉
  const searchable = showSearch || allowCreate

  const [isOpen, setIsOpen] = useState(false)
  // 输入框内容（搜索词）
  const [query, setQuery] = useState('')
  // 是否处于「输入过滤」状态；单选聚焦时会先回填当前选项文本，此时不按文本过滤
  const [typing, setTyping] = useState(false)
  // 默认隐藏，展开前会先算好位置再显示，避免面板先以错误位置渲染
  const [menuStyle, setMenuStyle] = useState<React.CSSProperties>({
    position: 'fixed',
    top: 0,
    left: 0,
    visibility: 'hidden',
  })
  const selectRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement | HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  const selectedSet = new Set(values)
  const optionMap = new Map(options.map((option) => [option.value, option]))
  // 已选项按选中顺序展示；选项已不存在（如账号被删除）时回退展示原始值
  const selectedOptions = values.map(
    (item) => optionMap.get(item) ?? { value: item, label: item },
  )
  const selectedOption = selectedOptions[0]

  const emit = (next: string[]) => {
    if (multiple) {
      ;(props.onChange as (value: string[]) => void)(next)
    } else {
      ;(props.onChange as (value: string) => void)(next[0] ?? '')
    }
  }

  const toggleOption = (optionValue: string) => {
    if (multiple) {
      emit(
        selectedSet.has(optionValue)
          ? values.filter((item) => item !== optionValue)
          : [...values, optionValue],
      )
      return
    }
    emit([optionValue])
    setIsOpen(false)
  }

  const removeValue = (optionValue: string) => {
    emit(values.filter((item) => item !== optionValue))
  }

  const clearAll = () => {
    emit([])
    setQuery('')
    setTyping(false)
  }

  const trimmedQuery = query.trim()
  const filterOptionFn =
    filterOption ??
    ((input: string, option: SelectOption) => {
      const keyword = input.trim().toLowerCase()
      if (!keyword) return true
      return (
        option.label.toLowerCase().includes(keyword) ||
        option.value.toLowerCase().includes(keyword)
      )
    })
  const filtering = searchable && trimmedQuery !== '' && (multiple || typing)
  const filteredOptions = filtering
    ? options.filter((opt) => filterOptionFn(trimmedQuery, opt))
    : options
  const canCreate =
    allowCreate && trimmedQuery !== '' && !options.some((opt) => opt.value === trimmedQuery)

  // 关闭时清空输入，避免下次打开残留上次的搜索词
  useEffect(() => {
    if (!isOpen) {
      setQuery('')
      setTyping(false)
    }
  }, [isOpen])

  // 点击外部关闭（面板已挂载到 body，需要单独判断）
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node
      if (selectRef.current?.contains(target)) return
      if (menuRef.current?.contains(target)) return
      setIsOpen(false)
    }

    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [])

  // 按触发器位置计算面板样式，空间不足时向上展开
  const computeMenuStyle = useCallback((): React.CSSProperties => {
    const trigger = triggerRef.current
    if (!trigger) return { position: 'fixed', visibility: 'hidden' }
    const rect = trigger.getBoundingClientRect()
    // 弹窗内的下拉：可用空间收在最近滚动容器内，避免面板溢出到弹窗底栏/遮罩上
    const scrollParent = getScrollParent(trigger)
    const containerRect = scrollParent?.getBoundingClientRect()
    const boundsTop = Math.max(VIEWPORT_PADDING, (containerRect?.top ?? 0) + MENU_GAP)
    const boundsBottom = Math.min(
      window.innerHeight - VIEWPORT_PADDING,
      (containerRect?.bottom ?? window.innerHeight) - MENU_GAP,
    )
    const spaceBelow = boundsBottom - rect.bottom - MENU_GAP
    const spaceAbove = rect.top - boundsTop - MENU_GAP
    const openUp = spaceBelow < Math.min(MENU_MAX_HEIGHT, 160) && spaceAbove > spaceBelow
    return {
      position: 'fixed',
      left: rect.left,
      width: rect.width,
      top: openUp ? undefined : rect.bottom + MENU_GAP,
      bottom: openUp ? window.innerHeight - rect.top + MENU_GAP : undefined,
      maxHeight: Math.max(120, Math.min(MENU_MAX_HEIGHT, openUp ? spaceAbove : spaceBelow)),
      zIndex: 9999,
      visibility: 'visible',
    }
  }, [])

  // 展开前同步算好位置，首帧就在正确位置，不会从别处移动过来
  const openMenu = useCallback(() => {
    setMenuStyle(computeMenuStyle())
    setIsOpen(true)
    if (searchable) {
      window.requestAnimationFrame(() => inputRef.current?.focus())
    }
  }, [computeMenuStyle, searchable])

  // 展开期间跟随页面滚动/窗口尺寸更新位置
  useLayoutEffect(() => {
    if (!isOpen) return

    const updatePosition = () => {
      const trigger = triggerRef.current
      if (!trigger) return
      // 触发器被滚出滚动容器可视区后关闭面板，避免输入框已看不见、选项还悬浮着
      const scrollParent = getScrollParent(trigger)
      if (scrollParent) {
        const triggerRect = trigger.getBoundingClientRect()
        const parentRect = scrollParent.getBoundingClientRect()
        if (triggerRect.bottom <= parentRect.top || triggerRect.top >= parentRect.bottom) {
          setIsOpen(false)
          return
        }
      }
      setMenuStyle(computeMenuStyle())
    }

    updatePosition()
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [isOpen, computeMenuStyle])

  const handleSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      setIsOpen(false)
      inputRef.current?.blur()
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (!isOpen) openMenu()
      return
    }
    if (event.key === 'Backspace' && multiple && !query && values.length > 0) {
      removeValue(values[values.length - 1])
      return
    }
    if (event.key !== 'Enter') return
    event.preventDefault()
    if (allowCreate && trimmedQuery && !options.some((opt) => opt.label === trimmedQuery)) {
      emit(multiple ? [...values, trimmedQuery] : [trimmedQuery])
      if (!multiple) setIsOpen(false)
      return
    }
    const first = filteredOptions.find((opt) => !opt.disabled)
    if (first) {
      toggleOption(first.value)
    }
  }

  const hasValue = values.length > 0
  // 选中的是 options 中真实的空值选项时不显示清除按钮（清空仍等于选中它，无意义）
  const isRealEmptyValueSelected = Boolean(emptyValueOption) && values[0] === ''
  const showClear = allowClear && hasValue && !disabled && !isRealEmptyValueSelected

  const triggerClasses = cn(
    'w-full flex items-center justify-between gap-2',
    'px-3 rounded-md text-sm text-left',
    multiple ? 'min-h-[38px] py-1.5' : 'py-2',
    'bg-white dark:bg-slate-700',
    'border border-slate-300 dark:border-slate-600',
    'hover:border-blue-400 dark:hover:border-blue-500',
    'focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent',
    'transition-colors duration-150',
    disabled && 'opacity-60 cursor-not-allowed bg-slate-100 dark:bg-slate-800',
    status === 'error' && 'border-red-500 hover:border-red-500 focus:ring-red-500',
    isOpen && 'ring-2 ring-blue-500 border-transparent',
  )

  const rightIcon = showClear ? (
    <span
      role="button"
      aria-label="清空"
      className="flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-full bg-slate-200 text-slate-500 hover:bg-slate-300 dark:bg-slate-600 dark:text-slate-300 dark:hover:bg-slate-500"
      onMouseDown={(event) => {
        event.preventDefault()
        event.stopPropagation()
      }}
      onClick={(event) => {
        event.stopPropagation()
        clearAll()
      }}
    >
      <X className="h-3 w-3" />
    </span>
  ) : searchable && !multiple && isOpen ? (
    <Search className="h-4 w-4 flex-shrink-0 text-slate-400" />
  ) : (
    <ChevronDown
      className={cn(
        'h-4 w-4 flex-shrink-0 text-slate-400 transition-transform duration-200',
        isOpen && 'rotate-180',
      )}
    />
  )

  const tagsNode = selectedOptions.map((opt) => (
    <Tag
      key={opt.key || opt.value}
      color="slate"
      className="!gap-1 border border-slate-300 !bg-slate-50 !px-1.5 !py-0.5 text-slate-600 dark:border-slate-600 dark:!bg-slate-700 dark:text-slate-300"
    >
      <span className="max-w-[140px] truncate">{opt.label}</span>
      <X
        className="h-3 w-3 flex-shrink-0 cursor-pointer text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
        onMouseDown={(event) => {
          event.preventDefault()
          event.stopPropagation()
        }}
        onClick={(event) => {
          event.stopPropagation()
          removeValue(opt.value)
        }}
      />
    </Tag>
  ))

  return (
    <div ref={selectRef} className={cn('relative', className)}>
      {/* 触发器：可搜索时内嵌输入框 */}
      {searchable ? (
        <div
          ref={(node) => {
            triggerRef.current = node
          }}
          role="combobox"
          aria-expanded={isOpen}
          aria-invalid={status === 'error' || undefined}
          onClick={() => {
            if (disabled) return
            if (!isOpen) openMenu()
            inputRef.current?.focus()
          }}
          className={cn(triggerClasses, 'cursor-text')}
        >
          {multiple ? (
            <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
              {tagsNode}
              <input
                ref={inputRef}
                type="text"
                value={query}
                disabled={disabled}
                placeholder={selectedOptions.length > 0 ? '' : placeholder}
                className="min-w-[60px] flex-1 bg-transparent text-sm text-slate-900 outline-none placeholder:text-slate-400 dark:text-slate-100"
                onChange={(event) => {
                  setQuery(event.target.value)
                  setTyping(true)
                  if (!isOpen) openMenu()
                }}
                onFocus={() => {
                  if (!isOpen) openMenu()
                  setTyping(true)
                }}
                onKeyDown={handleSearchKeyDown}
              />
            </span>
          ) : (
            <input
              ref={inputRef}
              type="text"
              value={isOpen ? query : selectedOption?.label ?? ''}
              disabled={disabled}
              placeholder={searchPlaceholder || placeholder}
              className="min-w-0 flex-1 bg-transparent text-sm text-slate-900 outline-none placeholder:text-slate-400 dark:text-slate-100"
              onChange={(event) => {
                setQuery(event.target.value)
                setTyping(true)
                if (!isOpen) openMenu()
              }}
              onFocus={(event) => {
                if (!isOpen) openMenu()
                // 聚焦时回填当前选项文本并全选，直接输入即可替换；未输入前不按文本过滤
                setQuery(selectedOption?.label ?? '')
                setTyping(false)
                window.requestAnimationFrame(() => event.target.select())
              }}
              onKeyDown={handleSearchKeyDown}
            />
          )}
          {rightIcon}
        </div>
      ) : (
        <button
          ref={(node) => {
            triggerRef.current = node
          }}
          type="button"
          onClick={() => {
            if (disabled) return
            if (isOpen) {
              setIsOpen(false)
            } else {
              openMenu()
            }
          }}
          onKeyDown={(event) => {
            if (disabled) return
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              if (isOpen) setIsOpen(false)
              else openMenu()
            } else if (event.key === 'Escape') {
              setIsOpen(false)
            } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              if (!isOpen) {
                openMenu()
                return
              }
              if (multiple) return
              const currentIndex = options.findIndex((opt) => opt.value === values[0])
              const delta = event.key === 'ArrowDown' ? 1 : -1
              const nextIndex = Math.min(Math.max(currentIndex + delta, 0), options.length - 1)
              const nextOption = options[nextIndex]
              if (nextOption && !nextOption.disabled) emit([nextOption.value])
            }
          }}
          disabled={disabled}
          aria-invalid={status === 'error' || undefined}
          className={triggerClasses}
        >
          {multiple ? (
            <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
              {selectedOptions.length > 0 ? (
                tagsNode
              ) : (
                <span className="text-slate-400">{placeholder}</span>
              )}
            </span>
          ) : (
            <span
              className={cn(
                'min-w-0 flex-1 truncate',
                selectedOption ? 'text-slate-900 dark:text-slate-100' : 'text-slate-400',
              )}
            >
              {selectedOption?.label || placeholder}
            </span>
          )}
          {rightIcon}
        </button>
      )}

      {/* 下拉菜单：挂载到 body，避免被表格/弹窗的 overflow 裁剪 */}
      {isOpen && createPortal(
        <div
          ref={menuRef}
          style={menuStyle}
          className={cn(
            'bg-white dark:bg-slate-800',
            'border border-slate-200 dark:border-slate-700',
            'rounded-md shadow-lg',
            'overflow-auto',
            'animate-in fade-in-0 duration-100',
          )}
        >
          {filteredOptions.length === 0 && !canCreate ? (
            <div className="px-3 py-2 text-sm text-slate-400 text-center">
              {filtering ? '无匹配结果' : '暂无选项'}
            </div>
          ) : (
            filteredOptions.map((option) => {
              const checked = selectedSet.has(option.value)
              return (
                <button
                  key={option.key || option.value}
                  type="button"
                  onClick={() => {
                    if (!option.disabled) toggleOption(option.value)
                  }}
                  disabled={option.disabled}
                  className={cn(
                    'w-full flex items-center justify-between gap-2',
                    'px-3 py-2 text-sm text-left',
                    'transition-colors duration-100',
                    option.disabled
                      ? 'text-slate-400 cursor-not-allowed'
                      : 'text-slate-700 dark:text-slate-200 hover:bg-blue-50 dark:hover:bg-slate-700',
                    checked && 'bg-blue-50 dark:bg-slate-700 text-blue-600 dark:text-blue-400',
                  )}
                >
                  <span className="truncate">{option.label}</span>
                  {checked && (
                    <Check className="w-4 h-4 text-blue-500 flex-shrink-0" />
                  )}
                </button>
              )
            })
          )}
          {canCreate && (
            <button
              type="button"
              onClick={() => {
                emit(multiple ? [...values, trimmedQuery] : [trimmedQuery])
                if (!multiple) setIsOpen(false)
              }}
              className="flex w-full items-center gap-2 border-t border-slate-100 px-3 py-2 text-left text-sm text-blue-600 hover:bg-blue-50 dark:border-slate-700 dark:text-blue-400 dark:hover:bg-slate-700"
            >
              <Plus className="h-4 w-4 flex-shrink-0" />
              <span className="truncate">
                {createLabel}「{trimmedQuery}」
              </span>
            </button>
          )}
        </div>,
        document.body,
      )}
    </div>
  )
}

export default Select