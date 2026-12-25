import { useEffect, useState } from 'react';
import { View, Text, StyleSheet, ActivityIndicator, ScrollView, Image, Alert } from 'react-native';
import { useColorScheme } from 'react-native';
import { Badge, Button, FormModal } from '@/components/ui';
import { colors, spacing, typography, radius } from '@/lib/theme';
import { STATUS_META } from '@/lib/groupBuyCodeStatus';
import { copyBase64Image, saveBase64Image } from '@/lib/imageTransfer';
import {
  exportGroupBuyCode,
  previewGroupBuyCodeImage,
  type GroupBuyCode,
  type GroupBuyCodePreviewResult,
} from '@/api/wrappers/group-buy-codes';

interface Props {
  visible: boolean;
  /** 要预览的券码（明细行打开）；关闭动画期间由页面保留上一张 */
  code: GroupBuyCode | null;
  onClose: () => void;
  /** 券码被标记为已导出后回调（刷新明细与汇总） */
  onExported: () => void;
}

/** 下载文件名中的非法字符替换为下划线 */
function sanitizeFileName(text: string): string {
  return text.replace(/[\\/:*?"<>|]/g, '_');
}

/**
 * 券码图片预览弹窗（单张券码，口径同 Web 端）
 *
 * 从券码明细行打开：按该券码绑定的账号+商品+规格渲染买家实际收到的票夹图，
 * 支持下载 / 复制图片。待使用的券码在下载或复制成功后标记为「已导出」，
 * 不再参与自动发货和手动发码；其他状态的券码只预览，不改状态。
 */
export function GroupBuyCodePreviewModal({ visible, code, onClose, onExported }: Props) {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];

  const [preview, setPreview] = useState<GroupBuyCodePreviewResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 待使用券码下载/复制成功后转为已导出；弹窗内据此切换状态徽章与提示
  const [exported, setExported] = useState(false);
  const [exporting, setExporting] = useState(false);

  // 每次打开（或切换券码）时重新渲染票夹图
  useEffect(() => {
    if (!visible || !code) return;
    let cancelled = false;
    setExported(code.status === 'exported');
    setExporting(false);
    setPreview(null);
    setError(null);
    setLoading(true);
    previewGroupBuyCodeImage(code.id)
      .then((result) => { if (!cancelled) setPreview(result); })
      .catch((e) => { if (!cancelled) setError((e as Error).message || '生成预览失败'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
    // 仅在打开与切换券码时触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, code?.id]);

  // 下载/复制成功后把待使用的券码标记为已导出；其他状态（含已导出）只提示操作结果
  async function markExported(actionText: string) {
    if (!code) return;
    if (code.status !== 'available' || exported) {
      Alert.alert('提示', `${actionText}图片`);
      return;
    }
    setExporting(true);
    try {
      const message = await exportGroupBuyCode(code.id);
      setExported(true);
      onExported();
      Alert.alert('提示', `${actionText}图片，${message || '券码已标记为已导出'}`);
    } catch (e) {
      const reason = e instanceof Error && e.message ? `（${e.message}）` : '，请刷新后重试';
      Alert.alert('提示', `${actionText}图片，但标记「已导出」失败${reason}`);
    } finally {
      setExporting(false);
    }
  }

  async function handleDownload() {
    if (!preview || exporting) return;
    try {
      await saveBase64Image(preview.image_base64, `团购券码-${sanitizeFileName(preview.code)}.png`);
    } catch {
      Alert.alert('提示', '保存失败，当前环境不支持保存图片');
      return;
    }
    await markExported('已下载');
  }

  async function handleCopy() {
    if (!preview || exporting) return;
    let ok = false;
    try {
      ok = await copyBase64Image(preview.image_base64);
    } catch {
      ok = false;
    }
    if (!ok) {
      Alert.alert('提示', '复制失败，当前环境不支持复制图片，请使用下载');
      return;
    }
    await markExported('已复制');
  }

  const meta = STATUS_META[exported ? 'exported' : code?.status || 'available'] || STATUS_META.available;
  const specText = code && (code.spec_name || code.spec_value) ? `${code.spec_name}:${code.spec_value}` : '';
  const hint = !code || code.status === 'exported' || (code.status === 'available' && exported)
    ? '该券码已导出，不再参与自动发货和手动发码'
    : code.status === 'available'
      ? '下载或复制图片后，券码将标记为「已导出」，不再参与自动发货和手动发码'
      : `${preview?.width || 0} × ${preview?.height || 0} · 与买家收到的发货图一致`;

  return (
    <FormModal visible={visible} onClose={onClose} title="预览券码图片" contentStyle={styles.sheet}>
      {code ? (
        <>
          {/* 表单区可滚动、底部按钮固定 */}
          <ScrollView style={styles.sheetScroll} contentContainerStyle={styles.sheetBody}>
            <View style={[styles.infoBox, { backgroundColor: c.surfaceAlt }]}>
              <View style={styles.infoText}>
                <Text style={[styles.codeText, { color: c.text }]}>{code.code}</Text>
                <Text style={[styles.itemSub, { color: c.textMuted }]}>
                  {code.item_title || '未命名商品'} · {code.item_id}{specText ? ` · ${specText}` : ''}
                </Text>
              </View>
              <Badge label={meta.label} variant={meta.variant} />
            </View>

            <View style={[styles.previewBox, { borderColor: c.border }]}>
              {loading ? (
                <ActivityIndicator color={c.primary} style={styles.previewPad} />
              ) : preview ? (
                <>
                  <Image
                    source={{ uri: `data:image/png;base64,${preview.image_base64}` }}
                    style={styles.previewImage}
                    resizeMode="contain"
                  />
                  <Text style={[styles.itemSub, { color: c.textMuted, textAlign: 'center' }]}>{hint}</Text>
                </>
              ) : (
                <Text style={[styles.itemSub, { color: c.error, textAlign: 'center' }]}>
                  {error || '券码图片生成失败，请关闭后重试'}
                </Text>
              )}
            </View>
          </ScrollView>

          <View style={styles.actions}>
            <Button label="取消" variant="secondary" onPress={onClose} disabled={exporting} style={styles.actionBtn} />
            <Button label="下载图片" variant="secondary" onPress={() => void handleDownload()} disabled={loading || !preview || exporting} style={styles.actionBtn} />
            <Button label="复制图片" onPress={() => void handleCopy()} loading={exporting} disabled={loading || !preview} style={styles.actionBtn} />
          </View>
        </>
      ) : null}
    </FormModal>
  );
}

const styles = StyleSheet.create({
  sheet: { maxHeight: '92%' },
  // 滚动区必须限定高度：FormModal 的 maxHeight 只裁切不约束子元素，不限高时底部按钮会被挤出屏幕
  sheetScroll: { maxHeight: 480 },
  sheetBody: { gap: spacing.md },
  infoBox: { borderRadius: radius.md, padding: spacing.md, flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm },
  infoText: { flex: 1 },
  codeText: { ...typography.caption, fontWeight: '600', fontFamily: 'monospace' },
  itemSub: { ...typography.small, marginTop: 2 },
  previewBox: { borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, padding: spacing.md, gap: spacing.sm, alignItems: 'center' },
  previewPad: { paddingVertical: spacing.xl },
  previewImage: { width: '100%', height: 320 },
  actions: { flexDirection: 'row', gap: spacing.sm },
  // 三个按钮并排，收紧内边距避免窄屏溢出
  actionBtn: { flex: 1, paddingHorizontal: spacing.sm },
});
